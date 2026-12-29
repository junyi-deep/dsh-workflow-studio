import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import {
  ArrowUpRight,
  Check,
  CircleAlert,
  CircleStop,
  Play,
  LoaderCircle,
  MessagesSquare,
  MonitorPlay,
  RotateCcw,
  Square,
  Workflow,
} from 'lucide-react'
import { ActionButton } from '@/components/action-button'
import { AgentIcon, HelpTip } from '@/components/context-help'
import { Textarea } from '@/components/ui/textarea'
import { api, post } from '@/lib/api'
import './automation-mode.css'

const route = '/copilot/automation'
type Job = {
  id: string
  prompt: string
  url: string
  status: 'running' | 'success' | 'failed' | 'cancelled'
  phase: string
  attempt: number
  calls?: number
  events: { at: string; text: string; kind: 'info' | 'step' | 'repair' | 'error' | 'success' }[]
  runs: { id: string; state: string; version: number }[]
  scripts: { id: string; version: number; name: string; steps: number }[]
  workflowId?: string
  workflowName?: string
  output?: string
  error?: string
}
type Status = {
  available: boolean
  reason?: string
  version?: string
  engine: 'claude'
  source: 'dsh-agent-bridge'
  job?: Job
}
type Props = { children: ReactNode; address?: string; busy: boolean; recording?: boolean }

function destination(prompt: string, address: string) {
  const found = prompt.match(/https?:\/\/[^\s<>"'`，。；、！？”’）】》]+/gi)
  const urls = new Set(found?.map((s) => s.replace(/[.,;!?\])]+$/, '')))
  if (urls.size > 1) return { error: '请只指定一个起始网址。' }
  const url = [...urls][0] ?? address.trim()
  if (!url) return { error: '请在需求中写明本机沙箱的完整网址。' }
  if (
    !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?(?:[/?#]|$)/i.test(url) ||
    url.length > 2048 ||
    !URL.canParse(url)
  )
    return { error: '仅支持 localhost 或 127.0.0.1 的 HTTP 和 HTTPS 网址。' }
  const parsed = new URL(url)
  const secret = /pass(word)?|token|secret|api[-_]?key|auth|cookie|credential|session|密码|口令|密钥|验证码|令牌/i
  if ([...parsed.searchParams.keys()].some((key) => secret.test(key)) || secret.test(parsed.hash))
    return { error: '请移除起始网址中的敏感参数。' }
  return { url, display: parsed.origin + parsed.pathname }
}

const labels = { running: '执行中', success: '执行成功', cancelled: '已停止', failed: '执行失败' }
const icons = { running: LoaderCircle, success: Check, cancelled: CircleStop, failed: CircleAlert }
const runLabels: Record<string, string> = {
  SUCCESS: '成功',
  FAILED: '失败',
  CANCELLED: '已取消',
  RUNNING: '执行中',
  QUEUED: '等待中',
}

function Progress({ job }: { job: Job }) {
  const feed = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const Icon = icons[job.status]
  useEffect(() => {
    if (follow.current && feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [job.events.length, job.scripts.length, job.runs.length, job.status])
  return (
    <>
      <div className="automation-status" data-state={job.status} role="status">
        <Icon aria-hidden size={16} className={job.status === 'running' ? 'animate-spin' : ''} />
        <strong>{job.status === 'running' ? job.phase || labels.running : labels[job.status]}</strong>
        <span>
          {job.calls ? '模型请求 ' + job.calls + ' 次 · ' : ''}
          {job.attempt > 0 ? '第 ' + job.attempt + ' / 3 轮' : '准备中'}
        </span>
      </div>
      <div
        ref={feed}
        className="automation-feed pretty-scroll"
        onScroll={(e) => {
          const el = e.currentTarget
          follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 40
        }}
      >
        <p className="turn user">{job.prompt}</p>
        <ol className="automation-timeline" aria-label="自主执行进展" aria-live="polite" aria-relevant="additions">
          {job.events.map((event, i) =>
            event.text === job.error ? null : (
              <li key={event.at + i} data-kind={event.kind}>
                <time dateTime={event.at}>
                  {new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false })}
                </time>
                <span>{event.text}</span>
              </li>
            ),
          )}
        </ol>
        {job.error && (
          <p role="alert" className="automation-error">
            {job.error}
          </p>
        )}
        {job.output && (
          <details className="automation-output" open={job.status === 'success'}>
            <summary data-tip="展开或收起本次工作流试跑的输出">试跑输出</summary>
            <pre className="pretty-scroll">{job.output}</pre>
          </details>
        )}
        <div className="automation-links">
          {job.scripts.map((s) => (
            <Link
              key={s.id + ':' + s.version}
              to={'/recorder?scriptId=' + encodeURIComponent(s.id) + '&version=' + s.version}
              data-tip={'在录制器中查看「' + s.name + '」第 ' + s.version + ' 版'}
            >
              <MonitorPlay aria-hidden /> <span>{s.name}</span>
              <small>
                {s.steps} 步 · v{s.version}
              </small>
            </Link>
          ))}
          {job.runs.map((r, i) => (
            <Link
              key={r.id}
              to={'/executions/' + encodeURIComponent(r.id)}
              data-tip="查看这次试跑的节点状态、输入输出和错误详情"
            >
              <Play aria-hidden />{' '}
              <span>
                第 {i + 1} 次试跑 · v{r.version}
              </span>
              <small data-state={r.state}>{runLabels[r.state] ?? r.state}</small>
            </Link>
          ))}
          {job.workflowId && (
            <Link
              to={'/designer/' + encodeURIComponent(job.workflowId)}
              aria-label="打开生成的工作流"
              data-tip="进入设计器查看生成的工作流和浏览器脚本节点"
            >
              <Workflow aria-hidden /> <span>{job.workflowName || '打开生成的工作流'}</span>
              <ArrowUpRight aria-hidden />
            </Link>
          )}
        </div>
      </div>
    </>
  )
}

export function AutomationMode({ children, address = '', busy, recording }: Props) {
  const [selected, select] = useState(false)
  const [data, setData] = useState<Status>()
  const [prompt, write] = useState('')
  const [sending, setSending] = useState(false)
  const [problem, setProblem] = useState('')
  const [connection, setConnection] = useState('')
  const job = data?.job
  const running = job?.status === 'running'
  const target = destination(prompt, address)

  // The task belongs to the server. Closing the panel only stops polling.
  // Pause reads during mutations so a slow response cannot undo a stop.
  useEffect(() => {
    if (sending) return
    const controller = new AbortController()
    let timer = 0
    async function refresh() {
      try {
        const result = await api<Status>(route, { signal: controller.signal })
        if (controller.signal.aborted) return
        setData(result)
        setConnection('')
        if (result.job?.status !== 'running') return
      } catch {
        if (controller.signal.aborted || !selected) return
        setConnection('暂时无法获取进展，正在重连。')
      }
      timer = window.setTimeout(refresh, 1500)
    }
    void refresh()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [selected, sending])

  if (!data?.available && !(selected && running)) return children
  const disabled = !!(sending || busy || recording || connection || !prompt.trim() || !target.url)
  async function submit() {
    if (sending || (!running && disabled)) return
    setSending(true)
    setProblem('')
    try {
      const result = running
        ? await post<Job>(route + '/cancel', { id: job.id })
        : await post<Job>(route, { prompt: prompt.trim(), url: target.url, confirm: true })
      setData((previous) => previous && { ...previous, job: result })
      if (!running) write('')
    } catch (error) {
      setProblem((error as Error).message)
    } finally {
      setSending(false)
    }
  }
  return (
    <>
      <div role="group" aria-label="选择助手模式" className="automation-modes">
        <ActionButton
          size="sm"
          label="普通助手"
          variant="ghost"
          aria-pressed={!selected}
          tooltip="返回普通助手，保留当前对话。已开始的任务会继续运行"
          onClick={() => select(false)}
        >
          <MessagesSquare />
          普通助手
        </ActionButton>
        <ActionButton
          size="sm"
          label="Claude Code · 自主执行"
          variant="ghost"
          aria-pressed={selected}
          tooltip={['dsh-agent-bridge', data?.version, '使用本机 Claude Code 探索沙箱页面、生成脚本和工作流并试跑']
            .filter(Boolean)
            .join(' · ')}
          disabled={busy && !running}
          onClick={() => select(true)}
        >
          {running ? <LoaderCircle aria-hidden className="animate-spin" /> : <AgentIcon agent="claude" />}
          Claude Code · 自主执行
        </ActionButton>
      </div>
      {!selected ? (
        children
      ) : (
        <section className="automation-panel" aria-label="Claude Code 自主执行">
          {job ? (
            <Progress key={job.id} job={job} />
          ) : (
            <div className="automation-feed automation-start pretty-scroll">
              <h3>
                描述目标，自动生成工作流{' '}
                <HelpTip
                  label="自主执行说明"
                  text="Claude Code 会在独立浏览器中探索页面、录制步骤，再编排工作流。试跑失败时会分析原因并尝试修复。"
                />
              </h3>
              <p>仅支持声明可重复测试的本机站点，已打开的页面和当前草稿会保留。</p>
              <details>
                <summary data-tip="查看本机沙箱地址和响应头要求">哪些页面可以试跑？</summary>
                请使用 localhost 或 127.0.0.1 网址。站点的 HEAD 响应必须包含
                <code>X-Workflow-Studio-Sandbox: disposable</code>，否则不会开始探索。
              </details>
            </div>
          )}
          {problem && (
            <p role="alert" className="automation-error">
              {problem}
            </p>
          )}
          {connection && (
            <p role="status" className="automation-error">
              {connection}
            </p>
          )}
          {running ? (
            <div className="automation-stop">
              <span>收起后会继续执行</span>
              <ActionButton
                size="sm"
                label="停止自主执行"
                tooltip="停止当前探索、编排和试跑，保留已生成的记录"
                variant="outline"
                disabled={sending}
                onClick={submit}
              >
                <Square />
                {sending ? '正在停止' : '停止自主执行'}
              </ActionButton>
            </div>
          ) : (
            <div className="automation-compose">
              {job && (
                <ActionButton
                  size="sm"
                  variant="ghost"
                  label="复用上次需求"
                  tooltip="将上次的需求和起始网址填入输入框，确认后才会运行"
                  disabled={sending}
                  onClick={() => write(job.prompt.includes(job.url) ? job.prompt : job.url + ' ' + job.prompt)}
                >
                  <RotateCcw />
                  复用上次需求
                </ActionButton>
              )}
              <Textarea
                aria-label="自主执行需求"
                maxLength={4000}
                value={prompt}
                placeholder={
                  address
                    ? '描述操作和预期结果，可沿用录制地址…'
                    : '打开 http://localhost:3000，查询待发货订单并核对库存…'
                }
                readOnly={sending}
                onChange={(e) => {
                  write(e.target.value)
                  setProblem('')
                }}
              />
              <p className="automation-target" data-invalid={!!(target.error && (address || prompt.trim()))}>
                {recording ? '请先停止当前录制，再开始自主执行。' : (target.error ?? '起始页 · ' + target.display)}
              </p>
              <p>
                点击即同意将需求和页面内容交给本机 Claude Code 使用的模型，在本机沙箱自动操作并试跑。最多 3
                轮，每轮录制至多 45 步，随时可停。
              </p>
              <ActionButton
                size="sm"
                label="同意并开始自主执行"
                tooltip="授权在指定的本机沙箱中探索、录制、创建工作流并试跑"
                disabled={disabled}
                onClick={submit}
              >
                {sending ? <LoaderCircle className="animate-spin" /> : <Play />}
                {sending ? '正在启动' : '同意并开始自主执行'}
              </ActionButton>
            </div>
          )}
        </section>
      )}
    </>
  )
}
