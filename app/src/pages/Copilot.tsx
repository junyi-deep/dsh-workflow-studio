import { useState, useEffect, useRef } from 'react'
import { Link, useSearchParams } from 'react-router'
import { ArrowUp, Check, RotateCcw, Sparkles, Square, TextSearch, X } from 'lucide-react'
import { toast } from 'sonner'
import { api, post, jsonBody } from '@/lib/api'
import { useApiData } from '@/hooks/use-api'
import type { WorkflowDefinition, WorkflowRecord, Capabilities } from '@/lib/types'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { WorkflowDiff } from '@/components/diff'
import { ErrorState, PageLoading } from '@/components/page-state'
import { inConversation, sessionCommand } from '@/lib/session-draft'
import { ProposalCanvas } from './workbench/ProposalCanvas'
import { SessionComposer } from './SessionComposer'
import { redactDefinition } from '@/lib/workflow'

type Proposal = {
  definition: WorkflowDefinition
  summary?: string
  plan?: string[]
  risks?: string[]
  confirmToken: string
  expiresAt: string
  session?: boolean
  requestId?: string
}
type Props = {
  definition?: WorkflowDefinition
  workflowId?: string
  version?: number
  onApply?: (value: WorkflowDefinition) => void
  onSaved?: (id: string) => Promise<void>
}
type Turn = { role: 'user' | 'assistant'; text: string; session?: boolean }
type Edit = { saved: WorkflowRecord; before?: WorkflowDefinition }
function finish(p: Proposal) {
  if (p.requestId) sessionCommand('finish', p.requestId)
}
function cancel(p: Proposal) {
  finish(p)
  return post('/copilot/cancel', { confirmToken: p.confirmToken }).catch(() => undefined)
}

export function CopilotPanel({ definition, workflowId, version, onApply, onSaved }: Props) {
  const [sessionMode, setSessionMode] = useState(inConversation)
  const [prompt, setPrompt] = useState('')
  const [turns, setTurns] = useState<Turn[]>([])
  const [pending, setPending] = useState<Proposal | null>(null)
  const [busy, setBusy] = useState<'thinking' | 'reviewing' | 'saving' | ''>('')
  const [error, setError] = useState('')
  const [edit, setEdit] = useState<Edit>()
  const [confirmUndo, setConfirmUndo] = useState(false)
  const base = useRef('')
  const abort = useRef<AbortController | null>(null)
  const last = useRef<HTMLDivElement>(null)
  const caps = useApiData<Capabilities>(() => api('/capabilities'))
  const offline = caps.error || (caps.data && !(caps.data.copilot ?? caps.data.models))
  const snapshot = JSON.stringify([workflowId, version, definition])
  const changed = !!pending && base.current !== snapshot
  const messages = turns.filter((item) => Boolean(item.session) === sessionMode)
  const preview = useRef<HTMLElement>(null)
  const disabled = !!busy || !!offline
  useEffect(
    () => () => {
      abort.current?.abort()
    },
    [],
  )
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(
      () => {
        finish(pending)
        setPending(null)
        setError('提案已过期，请重新提交需求。')
      },
      Math.max(0, Date.parse(pending.expiresAt) - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [pending])
  useEffect(() => {
    if (pending && !error) preview.current?.scrollIntoView({ block: 'start' })
    else last.current?.scrollIntoView({ block: 'nearest' })
  }, [turns, pending, error])
  async function send(explain = false) {
    const input = explain ? '解释当前工作流，指出配置风险与改进建议' : prompt.trim()
    if (!input || disabled) return
    const controller = new AbortController()
    abort.current = controller
    const history = [...turns, { role: 'user' as const, text: input }]
    setBusy('thinking')
    setError('')
    setTurns(history)
    setPrompt('')
    const workflow = pending?.definition ?? definition
    const context = history
      .filter((item) => !item.session)
      .slice(-7)
      .map((item) => (item.role === 'user' ? '需求' : '答复') + ' ' + item.text)
      .join('\n')
      .slice(-20000)
    const path = explain ? 'explain' : workflow ? 'modify' : 'generate'
    try {
      const response = await api<Proposal & { explanation: string; suggestions: string[]; readOnly?: boolean }>(
        '/copilot/' + path,
        {
          method: 'POST',
          ...jsonBody({
            workflow: workflow && redactDefinition(workflow),
            ...(!explain ? { prompt: context, workflowId, expectedVersion: version } : {}),
          }),
          signal: controller.signal,
        },
      )
      if (controller.signal.aborted) return
      if (response.readOnly)
        setTurns([
          ...history,
          { role: 'assistant', text: [response.summary, ...(response.plan ?? [])].join('\n') },
        ])
      else if (explain)
        setTurns([
          ...history,
          { role: 'assistant', text: [response.explanation, ...response.suggestions].join('\n') },
        ])
      else {
        if (pending) void cancel(pending)
        base.current = snapshot
        setPending(response)
        setTurns([
          ...history,
          {
            role: 'assistant',
            text: response.summary || '已生成「' + response.definition.name + '」，请检查变更。',
          },
        ])
      }
    } catch (e) {
      setError(controller.signal.aborted ? '已停止生成。' : (e as Error).message)
      if (!explain) setPrompt(input)
    } finally {
      setBusy('')
    }
  }
  async function review(output: unknown, requestId?: string) {
    setBusy('reviewing')
    setError('')
    try {
      const response = await post<Proposal & { readOnly?: boolean }>('/copilot/review', {
        output,
        workflow: definition,
        ...(definition ? { workflowId, expectedVersion: version } : {}),
      })
      if (!response.readOnly) {
        if (pending) void cancel(pending)
        base.current = snapshot
        setPending({ ...response, session: true, requestId })
      }
      const text = response.readOnly
        ? [response.summary, ...(response.plan ?? [])].join('\n')
        : response.summary || '会话提案已通过校验，请检查变更。'
      setTurns((current) => [...current, { role: 'assistant', text, session: true }])
      return !response.readOnly
    } finally {
      setBusy('')
    }
  }
  async function save() {
    if (!pending || changed || busy) return
    setBusy('saving')
    setError('')
    try {
      const response = await post<{ workflow: WorkflowRecord; definition: WorkflowDefinition }>('/copilot/apply', {
        confirmToken: pending.confirmToken,
        draftOnly: !!onApply,
      })
      finish(pending)
      setPending(null)
      if (onApply) onApply(response.definition)
      else {
        setEdit({ saved: response.workflow, before: definition })
        await onSaved?.(response.workflow.id)
      }
      toast.success(onApply ? '已应用到画布，可通过撤销还原' : '已保存为未启用的工作流')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy('')
    }
  }
  async function undo() {
    if (!edit) return
    setBusy('saving')
    try {
      if (edit.before)
        await post(
          '/workflows/' + edit.saved.id,
          { definition: edit.before, expectedVersion: edit.saved.version },
          'PATCH',
        )
      else
        await api('/workflows/' + edit.saved.id + '?unused=true&expectedVersion=' + edit.saved.version, {
          method: 'DELETE',
        })
      setEdit(undefined)
      setConfirmUndo(false)
      await onSaved?.(edit.before ? edit.saved.id : '')
      toast.success('已撤销')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy('')
    }
  }
  return (
    <section className={'assistant-panel ' + (onApply ? 'embedded' : 'panel')} aria-label="AI Copilot">
      <div className="assistant-thread" aria-live="polite">
        {!messages.length && !pending && (
          <div className="assistant-start">
            <Sparkles size={26} />
            <h2>{definition ? '一起改进工作流' : '描述你想自动完成的任务'}</h2>
            <p>先审阅节点、连接与风险，再决定是否应用。</p>
            {(definition
              ? ['检查是否遗漏了失败分支', '为写入操作增加人工审批']
              : ['筛选 CSV 中金额大于 500 的订单', '每个工作日早上 9 点读取数据并生成摘要']
            ).map((text) => (
              <button key={text} onClick={() => setPrompt(text)}>
                {text}
              </button>
            ))}
          </div>
        )}
        {messages.map((m, i) => (
          <p key={i} className={'turn ' + m.role}>
            {m.text}
          </p>
        ))}
        {busy === 'thinking' && <p role="status">正在分析工作流…</p>}
        {pending && (
          <section ref={preview} className="studio-block">
            <h3>
              {pending.definition.name} · {pending.definition.nodes.length} 个节点
            </h3>
            <ProposalCanvas before={definition} after={pending.definition} />
            {pending.plan?.map((line, i) => (
              <p key={i}>
                {i + 1}. {line}
              </p>
            ))}
            {pending.risks?.map((risk) => (
              <p key={risk} className="notice">
                {risk}
              </p>
            ))}
            <WorkflowDiff before={definition} after={pending.definition} />
            <p className="muted">
              {changed
                ? '画布已经变化，请按最新内容重新生成提案。'
                : '请在 ' + new Date(pending.expiresAt).toLocaleTimeString('zh-CN') + ' 前确认。'}
            </p>
            <div className="toolbar">
              <Button
                size="sm"
                data-tip={onApply ? '应用为可撤销的画布修改' : '保存为未启用的工作流'}
                disabled={!!busy || changed}
                onClick={save}
              >
                <Check />
                {onApply ? '应用到画布' : '确认应用'}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!!busy}
                data-tip="放弃本次提案，保留原工作流"
                onClick={() => {
                  void cancel(pending)
                  setPending(null)
                }}
              >
                <X />
                取消提案
              </Button>
            </div>
          </section>
        )}
        {edit && !pending && (
          <div className="toolbar">
            <Button asChild variant="outline" size="sm">
              <Link to={'/designer/' + edit.saved.id}>在画布打开</Link>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={!!busy}
              onClick={() => (confirmUndo ? void undo() : setConfirmUndo(true))}
            >
              <RotateCcw />
              {!confirmUndo ? '撤销应用' : edit.before ? '确认恢复旧内容' : '确认删除未使用的新工作流'}
            </Button>
            {confirmUndo && (
              <Button variant="ghost" size="sm" onClick={() => setConfirmUndo(false)}>
                取消
              </Button>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <div ref={last} />
      </div>
      {!pending?.session && (
        <div className="composer">
          <div className="mb-1 flex flex-wrap gap-1" role="group" aria-label="选择助手来源">
            <Button
              size="sm"
              variant={sessionMode ? 'ghost' : 'secondary'}
              aria-pressed={!sessionMode}
              disabled={!!busy || !!pending}
              data-tip="通过 DSH 模型服务生成和校验提案，独立于会话"
              onClick={() => setSessionMode(false)}
            >
              模型直连
            </Button>
            <Button
              size="sm"
              variant={sessionMode ? 'secondary' : 'ghost'}
              aria-pressed={sessionMode}
              disabled={!!busy || !!pending}
              data-tip={
                inConversation ? '使用当前会话的模型，自动预览完整回复中的提案' : '通过 DSH 会话交换工作流提案'
              }
              onClick={() => setSessionMode(true)}
            >
              {inConversation ? '当前会话' : 'DSH 会话'}
            </Button>
          </div>
          {sessionMode ? (
            <SessionComposer
              definition={definition}
              prompt={prompt}
              setPrompt={setPrompt}
              review={review}
              snapshot={snapshot}
              blocked={!!busy}
            />
          ) : (
            <>
              {offline && (
                <p className="notice">
                  {caps.error?.message ?? '未连接可直调的模型。可切换到 DSH 会话。'}{' '}
                  <Link className="text-link" to="/settings">
                    查看连接
                  </Link>
                </p>
              )}
              <Textarea
                aria-label="描述工作流需求"
                placeholder="描述步骤、条件和预期结果…"
                maxLength={16000}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey)) void send()
                }}
              />
              <div className="toolbar">
                {definition && (
                  <Button variant="ghost" size="sm" disabled={disabled} onClick={() => void send(true)}>
                    <TextSearch />
                    解释流程
                  </Button>
                )}
                <span className="flex-1" />
                {busy === 'thinking' ? (
                  <Button size="sm" variant="outline" onClick={() => abort.current?.abort()}>
                    <Square />
                    停止
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    data-tip="发送需求（⌘ / Ctrl + Enter）"
                    disabled={disabled || !prompt.trim()}
                    onClick={() => void send()}
                  >
                    <ArrowUp />
                    发送
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}

export default function Copilot() {
  const [params, setParams] = useSearchParams()
  const [session, setSession] = useState(0)
  const list = useApiData<WorkflowRecord[]>(() => api('/workflows'))
  const selected = list.data?.find((item) => item.id === params.get('workflowId'))
  function choose(id: string) {
    setParams(id ? { workflowId: id } : {}, { replace: true })
  }
  return (
    <div className="studio-page assistant-page">
      <div className="page-heading">
        <div>
          <h1>AI Copilot</h1>
          <p>创建新流程，或基于已有版本生成修改提案。</p>
        </div>
        <select
          aria-label="工作流"
          value={selected?.id ?? ''}
          onChange={(e) => {
            choose(e.target.value)
            setSession((n) => n + 1)
          }}
        >
          <option value="">新建工作流</option>
          {list.data?.map((w) => (
            <option key={w.id} value={w.id}>
              {w.definition.name} · v{w.version}
            </option>
          ))}
        </select>
      </div>
      {list.error ? (
        <ErrorState message={list.error.message} retry={() => void list.refresh()} />
      ) : list.loading ? (
        <PageLoading />
      ) : (
        <CopilotPanel
          key={session}
          definition={selected?.definition}
          workflowId={selected?.id}
          version={selected?.version}
          onSaved={async (id) => {
            await list.refresh(true)
            choose(id)
          }}
        />
      )}
    </div>
  )
}
