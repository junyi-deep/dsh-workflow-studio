import { CopilotMentions, type Mention } from './workbench/CopilotMentions'
import { useState, useEffect, useRef } from 'react'
import { Link, useSearchParams } from 'react-router'
import { ArrowUp, BookOpen, Check, RotateCcw, Sparkles, Square, TextSearch, X } from 'lucide-react'
import { toast } from 'sonner'
import { api, post, jsonBody } from '@/lib/api'
import { useApiData } from '@/hooks/use-api'
import type { WorkflowDefinition, WorkflowRecord, Capabilities } from '@/lib/types'
import { Button } from '@/components/ui/button'
import { WorkflowDiff } from '@/components/diff'
import { ErrorState, PageLoading } from '@/components/page-state'
import { ProposalCanvas } from './workbench/ProposalCanvas'

type Proposal = {
  definition: WorkflowDefinition
  summary?: string
  plan?: string[]
  risks?: string[]
  confirmToken: string
  expiresAt: string
}
type Props = {
  canvas?: WorkflowDefinition
  focusedId?: string
  switching?: boolean
  onTarget?: (id: string) => void
  definition?: WorkflowDefinition
  workflowId?: string
  version?: number
  onApply?: (value: WorkflowDefinition) => void
  onSaved?: (id: string) => Promise<void>
}
type Turn = { role: 'user' | 'assistant'; text: string }
type Edit = { saved: WorkflowRecord; before?: WorkflowDefinition }
function cancel(p: Proposal) {
  return post('/copilot/cancel', { confirmToken: p.confirmToken }).catch(() => undefined)
}

export function CopilotPanel({
  definition,
  canvas,
  focusedId,
  workflowId,
  version,
  onApply,
  onSaved,
  switching,
  onTarget,
}: Props) {
  const [refs, setRefs] = useState<Mention[]>([])
  const [analysisOnly, setAnalysisOnly] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [turns, setTurns] = useState<Turn[]>([])
  const [pending, setPending] = useState<Proposal | null>(null)
  const [busy, setBusy] = useState<'thinking' | 'saving' | ''>('')
  const [error, setError] = useState('')
  const [edit, setEdit] = useState<Edit>()
  const [confirmUndo, setConfirmUndo] = useState(false)
  const base = useRef('')
  const abort = useRef<AbortController | null>(null)
  const last = useRef<HTMLDivElement>(null)
  const caps = useApiData<Capabilities>(() => api('/capabilities'))
  const offline = caps.error || (caps.data && !(caps.data.copilot ?? caps.data.models))
  const snapshot = JSON.stringify([workflowId, version, definition ?? canvas])
  const changed = !!pending && base.current !== snapshot
  const preview = useRef<HTMLElement>(null)
  const disabled = !!busy || !!offline || !!switching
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
    if (!input || disabled || changed) return
    const controller = new AbortController()
    abort.current = controller
    const history = [...turns, { role: 'user' as const, text: input }]
    setBusy('thinking')
    setError('')
    setTurns(history)
    if (!explain) setPrompt('')
    const workflow =
      pending?.definition ??
      definition ??
      (refs.some((r) => r.ref.kind !== 'type' && !r.ref.workflowId) ? canvas : undefined)
    const context = history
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
            workflow,
            prompt: context,
            references: refs.map((item) => item.ref),
            ...(!explain ? { analysisOnly, workflowId, expectedVersion: version } : {}),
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
      setTurns(turns)
      if (!explain) setPrompt(input)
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
      setPending(null)
      setRefs([])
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
      setRefs([])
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
        {!turns.length && !pending && (
          <div className="assistant-start">
            <Sparkles size={26} />
            <h2>{definition ? '一起改进工作流' : '描述你想自动完成的任务'}</h2>
            <p>用 @ 引用工作流或节点。修改前可以先预览差异。</p>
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
        {turns.map((m, i) => (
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
                ? '画布已经变化，请取消旧提案，再按最新内容生成。'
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
              data-tip="恢复上次修改，或移除新建且未使用的工作流"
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
      <div className="composer">
        {offline && (
          <p className="notice">
            {caps.error?.message ?? '请在 DSH 中连接可直接调用的模型。'}{' '}
            <Link className="text-link" to="/settings">
              查看连接
            </Link>
          </p>
        )}
        {refs.length > 0 && (
          <p className="mention-target">
            {analysisOnly
              ? '仅分析引用和上下文'
              : onApply
                ? '仅修改当前画布'
                : definition
                  ? '修改目标 · ' + definition.name
                  : '新建工作流 · 引用仅供参考'}
          </p>
        )}
        <CopilotMentions
          graph={pending?.definition ?? definition ?? canvas}
          currentId={workflowId}
          focusedId={focusedId}
          value={prompt}
          setValue={setPrompt}
          items={refs}
          change={setRefs}
          submit={() => void send()}
          onChooseTarget={
            !pending && onTarget
              ? (id) => {
                  // Keep existing canvas references bound to the original target.
                  if (workflowId && version)
                    setRefs((previous) =>
                      previous.map((item) =>
                        item.ref.kind === 'type' || item.ref.workflowId
                          ? item
                          : {
                              ...item,
                              ref: { ...item.ref, workflowId, version },
                              detail:
                                (definition?.name ?? '工作流') +
                                ' · v' +
                                version +
                                ' · ' +
                                item.detail.replace(/^当前画布 · /, ''),
                            },
                      ),
                    )
                  setEdit(undefined)
                  setConfirmUndo(false)
                  setTurns([])
                  setError('')
                  onTarget(id)
                }
              : undefined
          }
          locked={!!busy || !!switching}
        />
        <div className="toolbar">
          <Button
            size="sm"
            variant={analysisOnly ? 'secondary' : 'ghost'}
            aria-pressed={analysisOnly}
            disabled={!!busy}
            data-tip="开启后只回答问题，不生成修改提案"
            onClick={() => setAnalysisOnly(!analysisOnly)}
          >
            <BookOpen />
            仅分析
          </Button>
          {definition && (
            <Button
              variant="ghost"
              size="sm"
              data-tip="分析当前流程的步骤与风险，不生成修改提案"
              disabled={disabled || changed}
              onClick={() => void send(true)}
            >
              <TextSearch />
              解释流程
            </Button>
          )}
          <span className="flex-1" />
          {busy === 'thinking' ? (
            <Button
              size="sm"
              variant="outline"
              data-tip="停止生成，保留输入内容"
              onClick={() => abort.current?.abort()}
            >
              <Square />
              停止
            </Button>
          ) : (
            <Button
              size="sm"
              data-tip="发送需求（⌘ / Ctrl + Enter）"
              disabled={disabled || changed || !prompt.trim()}
              onClick={() => void send()}
            >
              <ArrowUp />
              发送
            </Button>
          )}
        </div>
      </div>
    </section>
  )
}

export default function Copilot() {
  const [params, setParams] = useSearchParams()
  const [resetKey, setResetKey] = useState(0)
  const id = params.get('workflowId') ?? ''
  const list = useApiData(async () => {
    const options = await api<{ id: string; version: number; name: string }[]>('/copilot/library')
    const selected = id ? await api<WorkflowRecord>('/workflows/' + encodeURIComponent(id)) : undefined
    return { options, selected }
  }, [id])
  const selected = list.data?.selected
  const switching = list.loading || (selected?.id ?? '') !== id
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
          disabled={list.loading}
          onChange={(e) => {
            choose(e.target.value)
            setResetKey((n) => n + 1)
          }}
        >
          <option value="">新建工作流</option>
          {list.data?.options.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name} · v{w.version}
            </option>
          ))}
        </select>
      </div>
      {list.error ? (
        <ErrorState message={list.error.message} retry={() => void list.refresh()} />
      ) : !list.data ? (
        <PageLoading />
      ) : (
        <CopilotPanel
          key={resetKey}
          onTarget={choose}
          switching={switching}
          definition={selected?.definition}
          workflowId={selected?.id}
          version={selected?.version}
          onSaved={async (nextId) => {
            if (nextId === id) await list.refresh(true)
            else choose(nextId)
          }}
        />
      )}
    </div>
  )
}
