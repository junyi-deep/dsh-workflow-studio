import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { actions, type Operation } from '@/lib/recording'
import { Check, ChevronDown, Copy, RotateCcw, Send, X } from 'lucide-react'
import { ActionButton } from '@/components/action-button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { StatusBadge } from '@/components/status-badge'
import { api, API_BASE, authFetch, jsonBody } from '@/lib/api'
import { formatDuration, formatFullDate, prettyJson, stateLabels } from '@/lib/format'
import type { ExecutionLog, NodeRun, WorkflowNode } from '@/lib/types'
import { problem } from './editor'
import { Choice } from './NodeSettings'
import { NodeIcon } from './GraphView'

function Screenshot({ node, step }: { node: NodeRun; step?: number }) {
  const [src, setSrc] = useState('')
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const url =
      API_BASE +
      '/runs/' +
      encodeURIComponent(node.runId) +
      '/nodes/' +
      encodeURIComponent(node.id) +
      '/screenshot' +
      (step ? '?step=' + step : '')
    let blobUrl = ''
    void authFetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error()
        const blob = await response.blob()
        if (controller.signal.aborted) return
        blobUrl = URL.createObjectURL(blob)
        setSrc(blobUrl)
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true)
      })
    return () => {
      controller.abort()
      if (blobUrl) URL.revokeObjectURL(blobUrl)
    }
  }, [node.runId, node.id, step])
  if (error) return <p className="graph-error">截图不可用或已超出安全预览限制。</p>
  if (!src) return <p className="text-xs">读取截图…</p>
  return (
    <figure className="overflow-hidden rounded-lg border">
      <figcaption className="flex items-center justify-between p-2 text-xs">
        浏览器截图
        <a href={src} target="_blank" rel="noreferrer" className="underline">
          原图
        </a>
      </figcaption>
      <img
        src={src}
        alt={node.nodeId + ' 浏览器截图'}
        onError={() => setError(true)}
        className="max-h-96 w-full object-contain"
      />
    </figure>
  )
}

export function Decision({
  node,
  definition,
  done,
}: {
  node: NodeRun
  definition?: WorkflowNode
  done: () => void
}) {
  const approval = node.nodeType === 'human-approval'
  const [comment, setComment] = useState('')
  const [value, setValue] = useState('true')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const key = String(definition?.config.key ?? node.nodeId)
  async function submit(approved?: boolean) {
    setBusy(true)
    setError('')
    try {
      const body = approval ? { nodeId: node.nodeId, approved, comment } : { key, value: JSON.parse(value) }
      await api('/runs/' + node.runId + (approval ? '/approve' : '/signal'), { method: 'POST', ...jsonBody(body) })
      done()
    } catch (cause) {
      setError(cause instanceof SyntaxError ? '请输入有效的 JSON 信号值' : problem(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-2 rounded-lg border border-[var(--yi-warning)]/30 bg-[var(--yi-warning-soft)] p-3 text-xs">
      <h4 className="font-medium">{approval ? '等待人工审批' : '等待信号 · ' + key}</h4>
      {approval ? (
        <>
          {typeof definition?.config.message === 'string' && <p>{definition.config.message}</p>}
          <Textarea
            aria-label="审批意见"
            className="bg-card text-xs"
            placeholder="审批意见（选填）"
            maxLength={2000}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
          />
          <div className="flex gap-2">
            <ActionButton
              size="sm"
              label="同意"
              tooltip="通过并继续执行同意分支"
              onClick={() => void submit(true)}
              disabled={busy}
            >
              <Check aria-hidden />
              同意
            </ActionButton>
            <ActionButton
              size="sm"
              variant="outline"
              label="拒绝"
              tooltip="拒绝并继续执行拒绝分支"
              onClick={() => void submit(false)}
              disabled={busy}
            >
              <X aria-hidden />
              拒绝
            </ActionButton>
          </div>
        </>
      ) : (
        <>
          <Textarea
            aria-label="信号值 JSON"
            className="graph-json bg-card"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <ActionButton
            size="sm"
            label="发送信号"
            tooltip="提交 JSON 并继续当前工作流"
            onClick={() => void submit()}
            disabled={busy}
          >
            <Send aria-hidden />
            发送信号
          </ActionButton>
        </>
      )}
      {error && (
        <p role="alert" className="graph-error">
          {error}
        </p>
      )}
    </div>
  )
}

function Fold({ title, value }: { title: string; value: unknown }) {
  const [visible, setVisible] = useState(false)
  return (
    <div>
      <ActionButton
        variant="ghost"
        size="sm"
        className="w-full justify-between"
        label={title}
        tooltip={(visible ? '收起' : '查看') + title}
        aria-expanded={visible}
        onClick={() => setVisible(!visible)}
      >
        <span>{title}</span>
        <ChevronDown className={visible ? 'rotate-180' : ''} aria-hidden />
      </ActionButton>
      {visible && <pre className="graph-output mt-1">{prettyJson(value)}</pre>}
    </div>
  )
}

function DataBlock({ title, value }: { title: string; value: unknown }) {
  const json = prettyJson(value)
  async function copy() {
    try {
      await navigator.clipboard.writeText(json)
      toast.success('已复制' + title)
    } catch {
      toast.error('剪贴板不可用，请选中文本手动复制。')
    }
  }
  return (
    <section className="execution-data">
      <div className="mb-1 flex items-center justify-between">
        <h4 className="text-xs font-semibold">{title}</h4>
        <ActionButton
          size="icon-sm"
          variant="ghost"
          tooltip={'复制' + title + ' JSON'}
          label={'复制' + title}
          onClick={() => void copy()}
        >
          <Copy aria-hidden />
        </ActionButton>
      </div>
      <pre className="graph-output pretty-scroll max-h-72" tabIndex={0} aria-label={title + '数据'}>
        {json}
      </pre>
    </section>
  )
}

type StepResult = { index: number; operation: string; durationMs: number; output: unknown }
function BrowserStepResults({ node, steps }: { node: NodeRun; steps: StepResult[] }) {
  const [expanded, expand] = useState<number>()
  return (
    <section className="space-y-2">
      <h4 className="text-xs font-semibold">脚本步骤 · {steps.length}</h4>
      <div className="pretty-scroll max-h-80 divide-y overflow-y-auto rounded-lg border">
        {steps.map((step) => {
          const open = expanded === step.index
          const name = actions[step.operation as Operation] || step.operation
          const label = '第 ' + step.index + ' 步 · ' + name
          return (
            <div key={step.index}>
              <ActionButton
                size="sm"
                variant="ghost"
                aria-expanded={open}
                className="w-full justify-start rounded-none text-xs"
                label={label}
                tooltip={(open ? '收起' : '查看') + '这一步的结果'}
                onClick={() => expand(open ? undefined : step.index)}
              >
                <Check aria-hidden className="text-primary" />
                <span className="truncate">{label}</span>
                <span className="ml-auto text-muted-foreground tabular-nums">
                  {formatDuration(step.durationMs)}
                </span>
                <ChevronDown aria-hidden className={open ? 'rotate-180' : ''} />
              </ActionButton>
              {open && (
                <div className="space-y-2 px-2 pb-2">
                  {step.operation === 'screenshot' && <Screenshot node={node} step={step.index} />}
                  <pre className="graph-output">{prettyJson(step.output)}</pre>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

export function DataPair({ input, output }: { input: unknown; output: unknown }) {
  return (
    <>
      <DataBlock title="输入" value={input} />
      <DataBlock title="输出" value={output} />
    </>
  )
}

export function NodeDetails({
  node,
  definition,
  retry,
  done,
  category,
  waiting,
}: {
  node: NodeRun
  definition?: WorkflowNode
  category?: string
  waiting: boolean
  retry?: () => void
  done: () => void
}) {
  const envelope =
    node.input && typeof node.input === 'object' && 'inputs' in node.input && 'value' in node.input
      ? node.input
      : undefined
  const output = node.output && typeof node.output === 'object' ? (node.output as Record<string, unknown>) : null
  const screenshot =
    output?.operation === 'screenshot' &&
    typeof output.path === 'string' &&
    ['browser-screenshot', 'browser'].includes(node.nodeType)
  const stack = typeof output?.stack === 'string' ? output.stack : ''
  return (
    <div className="execution-columns">
      <div className="execution-meta pretty-scroll space-y-2">
        <div className="flex items-center gap-2">
          <NodeIcon type={node.nodeType} category={category} config={definition?.config} />
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold">{definition?.name || node.nodeId}</h3>
            <p className="truncate font-mono text-[10px] text-muted-foreground">{node.nodeId}</p>
          </div>
          <StatusBadge state={node.state} />
        </div>
        <div className="grid grid-cols-2 gap-2 text-xs text-muted-foreground tabular-nums">
          <span>耗时 {formatDuration(node.durationMs)}</span>
          <span>尝试 {node.attempt}</span>
          <span>Token {node.tokens ?? '—'}</span>
          <span>迭代 {node.iteration}</span>
        </div>
        {waiting && node.state === 'WAITING' && <Decision node={node} definition={definition} done={done} />}
        {node.error && node.state !== 'WAITING' && (
          <p role="alert" className="graph-error">
            {node.error}
          </p>
        )}
        {retry && (
          <ActionButton
            size="sm"
            variant="outline"
            className="w-full"
            label="从此失败节点续跑"
            tooltip="沿用执行配置并复用成功节点的结果"
            onClick={retry}
          >
            <RotateCcw aria-hidden />
            从此失败节点续跑
          </ActionButton>
        )}
        {stack && <Fold title="异常堆栈" value={stack} />}
        {definition && <Fold title="节点配置（模型 Prompt／HTTP 请求）" value={definition.config} />}
        {!!node.attempts?.length && (
          <section className="space-y-1">
            <h4 className="mb-2 text-xs font-semibold">尝试记录</h4>
            {node.attempts.map((attempt) => (
              <div key={attempt.attempt} className="rounded-md bg-[var(--yi-rail)] px-3 py-2 text-xs">
                <div className="flex justify-between">
                  <span>
                    第 {attempt.attempt} 次 · {stateLabels[attempt.state]}
                  </span>
                  <span>{formatDuration(attempt.durationMs)}</span>
                </div>
                <p className="mt-1 text-[11px] text-muted-foreground">{formatFullDate(attempt.startedAt)}</p>
                {attempt.error && <p className="mt-1 break-all text-[var(--yi-danger)]">{attempt.error}</p>}
              </div>
            ))}
          </section>
        )}
        {screenshot && <Screenshot node={node} />}
        {node.nodeType === 'browser-script' && Array.isArray(output?.steps) && (
          <BrowserStepResults node={node} steps={output.steps} />
        )}
        {envelope && definition?.bindings?.inputs?.length && 'raw' in envelope ? (
          <details className="text-xs">
            <summary
              className="cursor-pointer text-muted-foreground"
              data-tip="查看映射前的原始数据，核对取值来源"
            >
              映射前的输入
            </summary>
            <DataBlock title="连线传入" value={envelope.raw} />
          </details>
        ) : null}
      </div>
      <DataPair input={envelope ? envelope.value : node.input} output={node.output} />
    </div>
  )
}

export function LogPanel({ logs }: { logs: ExecutionLog[] }) {
  const [level, setLevel] = useState('all')
  const [query, setQuery] = useState('')
  const visible = logs.filter(
    (log) => (level === 'all' || level === log.level) && log.message.toLowerCase().includes(query.toLowerCase()),
  )
  return (
    <>
      <div className="grid max-w-xl grid-cols-[minmax(0,1fr)_115px] gap-2">
        <Input
          aria-label="搜索日志"
          type="search"
          className="text-xs"
          placeholder="搜索日志"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Choice
          title="日志级别"
          value={level}
          set={setLevel}
          options={[
            ['all', '全部级别'],
            ['info', '信息'],
            ['debug', '调试'],
            ['warn', '警告'],
            ['error', '错误'],
          ]}
        />
      </div>
      <p className="text-xs text-muted-foreground">
        显示 {visible.length} / {logs.length} 条日志
      </p>
      <div className="divide-y">
        {visible.map((log) => (
          <div key={log.id} className="execution-log">
            <div className="flex gap-2 text-[11px] text-muted-foreground">
              <span className={'font-mono uppercase ' + (log.level === 'error' ? 'text-[var(--yi-danger)]' : '')}>
                {log.level}
              </span>
              <time>{formatFullDate(log.createdAt)}</time>
              <span className="ml-auto">#{log.id}</span>
            </div>
            <p className="text-xs wrap-anywhere">{log.message}</p>
            {log.data != null && (
              <pre className="overflow-auto text-[11px] whitespace-pre-wrap text-muted-foreground">
                {prettyJson(log.data)}
              </pre>
            )}
          </div>
        ))}
      </div>
    </>
  )
}
