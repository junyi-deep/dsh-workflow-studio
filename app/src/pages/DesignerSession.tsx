import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AtSign, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import { post } from '@/lib/api'
import { attachDesignerChat, type Quote } from '@/lib/designer-chat'
import type { WorkflowDefinition } from '@/lib/types'
import { Button } from '@/components/ui/button'
import { WorkflowDiff } from '@/components/diff'
import { arrangeProposal } from './workbench/graph'
import { ProposalCanvas } from './workbench/ProposalCanvas'
import { SessionReferences, type Mention } from './workbench/SessionReferences'

type Props = {
  canvas: WorkflowDefinition
  generate: boolean
  focusedId?: string
  draftSessionKey: string
  workflowId?: string
  version?: number
  onApply: (value: WorkflowDefinition) => void
}
type Proposal = {
  definition: WorkflowDefinition
  summary?: string
  plan?: string[]
  risks?: string[]
  readOnly?: boolean
  confirmToken: string
  expiresAt: string
}
type Trial = { message: string; output?: string }
type Request = { id: string; snapshot: string }

export default function DesignerSession({
  canvas,
  generate,
  focusedId,
  draftSessionKey,
  workflowId,
  version,
  onApply,
}: Props) {
  const anchor = useRef<HTMLDivElement>(null)
  const [quote, connect] = useState<Quote>()
  const [attempt, retry] = useState(0)
  const [failure, fail] = useState('')
  const [error, report] = useState('')
  const [busy, wait] = useState(false)
  const [hint, setHint] = useState('先加入画布或节点，再在会话中描述需求。修改需确认后应用。')
  const [picker, pick] = useState(false)
  const [pending, review] = useState<Proposal & { snapshot: string }>()
  const [trial, setTrial] = useState<Trial>()
  const request = useRef<Request | undefined>(undefined)
  const snapshot = JSON.stringify([workflowId, version, canvas])
  const latest = useRef(snapshot)
  const receive = useRef<(id: string, value: unknown) => void>(() => {})
  const { workspaceId, sessionId } = canvas.settings
  const focused = canvas.nodes.find((n) => n.id === focusedId)
  useLayoutEffect(() => {
    latest.current = snapshot
    receive.current = async (id, proposal) => {
      const current = request.current
      if (current?.id !== id || busy || pending) return
      if (current.snapshot !== snapshot) return report('画布已变化，请重新引用后再编排。')
      wait(true)
      report('')
      try {
        const result = await post<Proposal>('/designer/preview', {
          workflow: canvas,
          generate,
          workflowId,
          expectedVersion: version,
          proposal,
        })
        if (result.readOnly) return toast.info(result.summary || '校验通过')
        setTrial(undefined)
        review({ ...result, snapshot })
      } catch (e) {
        report((e as Error).message)
      } finally {
        wait(false)
      }
    }
  })
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const unavailable = (reason = '当前窗口无法挂载 DSH 原生会话，请从 DSH 打开工作台。') => {
      if (!signal.aborted) {
        fail(reason)
        controller.abort()
      }
    }
    async function start() {
      if (!window.frameElement) return unavailable()
      const binding = await post<{ sessionId: string }>(
        '/dsh/designer-session',
        workflowId ? { workflowId } : { draftSessionKey, workspaceId, sessionId },
      )
      if (signal.aborted || !anchor.current) return
      attachDesignerChat(anchor.current, binding.sessionId, signal, {
        ready: (add) => connect(() => add),
        fail: () => unavailable(),
        requestId: () => request.current?.id,
        propose: (id, value) => receive.current(id, value),
      })
    }
    void start().catch((e) => unavailable(e.message))
    return () => {
      controller.abort()
      request.current = undefined
    }
  }, [workflowId, draftSessionKey, workspaceId, sessionId, attempt])

  async function insert(references: Mention['ref'][]) {
    if (!quote || busy) return
    wait(true)
    report('')
    const id = crypto.randomUUID()
    try {
      const { text } = await post<{ text: string }>('/designer/context', {
        workflow: canvas,
        generate,
        requestId: id,
        references,
      })
      if (latest.current !== snapshot) throw Error('画布已变化，请重新引用。')
      const body = references.length
        ? references.map((r) => r.nodeId || r.nodeType || '工作流').join('、')
        : canvas.name
      pick(false)
      if (!quote(text, { label: '工作流', title: canvas.name + ' · AI 编排', body }))
        throw Error('请等待 DSH 输入框就绪后重试。')
      request.current = { id, snapshot }
      setHint('已加入 DSH 草稿，请补充需求后发送。')
    } catch (e) {
      report((e as Error).message)
    } finally {
      wait(false)
    }
  }
  async function action(kind: 'apply' | 'cancel' | 'test') {
    if (!pending || busy) return
    wait(true)
    report('')
    try {
      const result = await post<Trial & { definition: WorkflowDefinition }>('/copilot/' + kind, {
        confirmToken: pending.confirmToken,
        draftOnly: true,
      })
      if (kind === 'test') {
        setTrial(result)
        return
      }
      review(undefined)
      request.current = undefined
      setHint('再次编排前，请先加入最新画布或节点。')
      if (kind === 'apply') {
        if (latest.current !== pending.snapshot) throw Error('画布已变化，未应用旧提案。')
        onApply(arrangeProposal(result.definition))
        toast.success('已应用到画布，可撤销')
      }
    } catch (e) {
      report((e as Error).message)
      if (kind === 'cancel') review(undefined)
    } finally {
      wait(false)
    }
  }
  const changed = pending && pending.snapshot !== snapshot
  return (
    <section className="flex h-full min-h-0 flex-col text-sm" aria-label="工作流会话">
      {!picker && !pending && (
        <div className="flex flex-wrap items-center gap-1 border-b px-2 py-2">
          <Button
            size="sm"
            data-tip="将当前画布加入 DSH 会话，生成编排建议"
            disabled={!quote || busy}
            onClick={() => insert([])}
          >
            <Sparkles />
            AI 编排
          </Button>
          <Button
            size="sm"
            data-tip="选择要引用的工作流或节点"
            variant="outline"
            disabled={!quote || busy}
            onClick={() => pick(true)}
          >
            <AtSign />
            引用
          </Button>
          {focused && (
            <Button
              size="sm"
              variant="ghost"
              className="max-w-40"
              disabled={!quote || busy}
              onClick={() => insert([{ kind: 'node', nodeId: focused.id }])}
            >
              <span className="truncate">引用 {focused.name}</span>
            </Button>
          )}
          <p role="status" className="w-full px-1 pt-1 text-xs text-muted-foreground">
            {hint}
          </p>
        </div>
      )}
      {failure ? (
        <div className="p-3" role="alert">
          {failure}
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              fail('')
              retry((v) => v + 1)
            }}
          >
            重试
          </Button>
        </div>
      ) : (
        !quote && <p className="p-3">正在打开 DSH 会话…</p>
      )}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {picker && (
        <SessionReferences
          graph={canvas}
          currentId={workflowId}
          focusedId={focusedId}
          insert={insert}
          close={() => pick(false)}
        />
      )}
      {pending && (
        <div className="min-h-0 flex-1 overflow-auto pretty-scroll p-3 space-y-3">
          <h3 className="font-medium">编排预览 · {pending.definition.name}</h3>
          {pending.summary && <p>{pending.summary}</p>}
          <ProposalCanvas before={generate ? undefined : canvas} after={pending.definition} />
          {pending.plan?.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
          {pending.risks?.map((risk) => (
            <p key={risk} className="notice">
              {risk}
            </p>
          ))}
          <WorkflowDiff before={generate ? undefined : canvas} after={pending.definition} />
          {trial && (
            <div role="status">
              {trial.message}
              {trial.output && <pre className="whitespace-pre-wrap">{trial.output}</pre>}
            </div>
          )}
          <p>
            {changed
              ? '画布已变化，请取消旧提案。'
              : '请在 ' + new Date(pending.expiresAt).toLocaleTimeString('zh-CN') + ' 前确认。'}
          </p>
          <div className="flex gap-2 flex-wrap">
            <Button size="sm" disabled={busy || changed} onClick={() => action('apply')}>
              应用到画布
            </Button>
            <Button size="sm" variant="outline" disabled={busy || changed} onClick={() => action('test')}>
              安全试跑
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => action('cancel')}>
              取消提案
            </Button>
          </div>
        </div>
      )}
      <div
        ref={anchor}
        className="min-h-0 flex-1"
        style={{ display: picker || pending || failure ? 'none' : 'block' }}
      />
    </section>
  )
}
