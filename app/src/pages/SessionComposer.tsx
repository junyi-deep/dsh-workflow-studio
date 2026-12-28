import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { Clipboard, ClipboardPaste, MessageSquarePlus, ScanText, Square } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { ActionButton } from '@/components/action-button'
import { Textarea } from '@/components/ui/textarea'
import type { WorkflowDefinition } from '@/lib/types'
import {
  inConversation,
  draft,
  fillDraft,
  sessionCommand,
  fingerprint,
  type SessionUpdate,
} from '@/lib/session-draft'
import { parseProposal } from '@/lib/session-proposal'

type Props = {
  prompt: string
  setPrompt: (value: string) => void
  definition?: WorkflowDefinition
  snapshot: string
  review: (output: unknown, requestId?: string) => Promise<boolean>
  blocked: boolean
}

export function SessionComposer({ prompt, setPrompt, definition, snapshot, review, blocked }: Props) {
  const [reading, setReading] = useState(false)
  const [response, setResponse] = useState('')
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState('')
  const [request, setRequest] = useState<SessionUpdate>()
  const [subscription, resubscribe] = useState(0)
  const watcher = useRef('')
  const timeout = useRef<number | undefined>(undefined)
  const label = inConversation ? '填入当前会话' : '复制给 DSH'

  const receive = useEffectEvent(async (update: SessionUpdate, signal: AbortSignal) => {
    if (update.phase === 'waiting' || update.phase === 'generating') {
      setRequest(update)
      setError('')
      return
    }
    setWaiting(true)
    setError('')
    try {
      if (update.error) throw new Error(update.error)
      if (update.base && update.base !== (await fingerprint(snapshot)))
        throw new Error('发送需求后画布或版本已变化，请基于最新内容重新生成提案。')
      if (signal.aborted) return
      const output = parseProposal(update.text ?? '')
      if (await review(output, update.id)) return
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setWaiting(false)
      setRequest(undefined)
    }
    if (!signal.aborted && update.id) sessionCommand('finish', update.id)
  })

  useEffect(() => {
    if (!inConversation) return
    const controller = new AbortController()
    const key = crypto.randomUUID()
    watcher.current = key
    const listen = (event: MessageEvent) => {
      if (
        event.origin !== location.origin ||
        event.source !== window.parent ||
        event.data?.type !== 'dsh-workflow-studio:proposal' ||
        !watcher.current ||
        event.data.watcher !== watcher.current
      )
        return
      if (event.data.phase === 'reply' || event.data.phase === 'error') watcher.current = ''
      clearTimeout(timeout.current)
      void receive(event.data, controller.signal)
    }
    window.addEventListener('message', listen)
    sessionCommand('watch', key)
    return () => {
      controller.abort()
      clearTimeout(timeout.current)
      window.removeEventListener('message', listen)
      sessionCommand('unwatch', key)
    }
  }, [subscription])

  async function submit() {
    if (blocked || waiting || request) return
    setError('')
    setWaiting(true)
    try {
      if (reading) {
        await review(parseProposal(response))
        setResponse('')
        setReading(false)
      } else {
        const text = await draft(prompt.trim(), definition)
        if (inConversation) {
          await fillDraft(text, await fingerprint(snapshot))
          resubscribe((value) => value + 1)
        } else {
          await navigator.clipboard.writeText(text)
          toast.success('已复制，请粘贴到 DSH 会话并检查后发送。')
        }
      }
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setWaiting(false)
    }
  }

  if (request || (inConversation && blocked))
    return (
      <div className="flex items-center gap-2 px-2">
        <p role="status" className="flex-1 text-xs leading-5 text-muted-foreground">
          {blocked || waiting
            ? '正在校验工作流提案…'
            : request?.phase === 'generating'
              ? '已发送，回复完成后将自动预览。'
              : '请在 DSH 输入框确认发送，保留末尾的请求标记。'}
        </p>
        <ActionButton
          size="sm"
          variant="ghost"
          disabled={blocked || waiting}
          label="停止等待"
          tooltip="停止读取这次回复，保留 DSH 草稿和会话"
          onClick={() => {
            if (request?.id) sessionCommand('finish', request.id)
            setRequest(undefined)
            resubscribe((value) => value + 1)
          }}
        >
          <Square aria-hidden />
          停止等待
        </ActionButton>
      </div>
    )

  return (
    <>
      <p className="mb-1 px-2 text-xs leading-5 text-muted-foreground">
        {reading
          ? '粘贴助手返回的 JSON。校验通过后会显示差异，等待你确认。'
          : (inConversation
              ? '在 DSH 中发送后自动预览提案，确认后才会应用。'
              : '在 DSH 会话的「工作流」标签中可自动读取回复。') +
            (definition ? '仅附带节点 ID、类型和连线。' : '')}
      </p>
      <Textarea
        aria-label={reading ? '会话提案 JSON' : '描述工作流需求'}
        placeholder={reading ? '{"summary":"…","actions":[…]}' : '描述步骤、条件和预期结果…'}
        value={reading ? response : prompt}
        maxLength={reading ? 500000 : 16000}
        onChange={(e) => (reading ? setResponse : setPrompt)(e.target.value)}
      />
      {error && (
        <p role="alert" className="mb-2 px-2 text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="toolbar">
        {inConversation ? (
          <ActionButton
            size="sm"
            variant="ghost"
            label="读取最新回复"
            tooltip="只校验当前会话最近一轮的最终回复，适用于已发送的提案"
            disabled={waiting || blocked}
            onClick={() => {
              watcher.current = crypto.randomUUID()
              setWaiting(true)
              timeout.current = window.setTimeout(() => {
                watcher.current = ''
                setError('DSH 未响应，请重新打开会话的工作流标签。')
                setWaiting(false)
              }, 4000)
              sessionCommand('latest', watcher.current)
            }}
          >
            <ScanText aria-hidden />
            读取最新回复
          </ActionButton>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            disabled={waiting || blocked}
            data-tip={reading ? '返回会话需求编辑' : '审阅 DSH 助手返回的 JSON'}
            onClick={() => {
              setError('')
              setReading(!reading)
            }}
          >
            <ClipboardPaste aria-hidden />
            {reading ? '返回需求' : '粘贴提案'}
          </Button>
        )}
        <span className="flex-1" />
        <ActionButton
          size="sm"
          label={reading ? '校验提案' : label}
          tooltip={
            reading
              ? '检查节点与操作并显示差异'
              : inConversation
                ? '填入空白草稿，由你发送后自动读取本轮回复'
                : '复制需求、结构与可用节点到剪贴板'
          }
          loading={waiting}
          disabled={blocked || !(reading ? response : prompt).trim()}
          onClick={() => void submit()}
        >
          {reading ? (
            <ScanText aria-hidden />
          ) : inConversation ? (
            <MessageSquarePlus aria-hidden />
          ) : (
            <Clipboard aria-hidden />
          )}
          {reading ? '校验提案' : label}
        </ActionButton>
      </div>
    </>
  )
}
