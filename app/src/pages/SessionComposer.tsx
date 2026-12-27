import { useState } from 'react'
import { Clipboard, ClipboardPaste, MessageSquarePlus, ScanText } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { ActionButton } from '@/components/action-button'
import { Textarea } from '@/components/ui/textarea'
import type { WorkflowDefinition } from '@/lib/types'
import { inConversation, draft, fillDraft } from '@/lib/session-draft'

type Props = {
  prompt: string
  setPrompt: (value: string) => void
  definition?: WorkflowDefinition
  review: (output: unknown) => Promise<void>
  blocked: boolean
}

export function SessionComposer({ prompt, setPrompt, definition, review, blocked }: Props) {
  const [reading, setReading] = useState(false)
  const [response, setResponse] = useState('')
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState('')
  const label = inConversation ? '填入当前会话' : '复制给 DSH'
  async function submit() {
    if (blocked || waiting) return
    setError('')
    setWaiting(true)
    try {
      if (reading) {
        const raw = response.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
        const output = JSON.parse(raw)
        if (!Array.isArray(output?.actions)) throw new Error('请粘贴包含 actions 数组的 JSON 提案。')
        await review(output)
        setResponse('')
        setReading(false)
      } else {
        const text = await draft(prompt.trim(), definition)
        if (inConversation) await fillDraft(text)
        else await navigator.clipboard.writeText(text)
        toast.success(
          inConversation ? '已填入 DSH 输入框，请检查后手动发送。' : '已复制，请粘贴到 DSH 会话并检查后发送。',
        )
      }
    } catch (cause) {
      setError(cause instanceof SyntaxError ? '无法解析 JSON，请只粘贴提案内容。' : (cause as Error).message)
    } finally {
      setWaiting(false)
    }
  }
  return (
    <>
      <p className="mb-1 px-2 text-xs leading-5 text-muted-foreground">
        {reading
          ? '粘贴助手返回的 JSON。校验通过后会显示差异，等待你确认。'
          : (inConversation
              ? '由当前会话的模型处理，需手动发送。'
              : '也可从 DSH 会话的「工作流」标签直接填入草稿。') +
            (definition ? '附带节点 ID、类型和连线，不含参数。' : '')}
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
        <span className="flex-1" />
        <ActionButton
          size="sm"
          label={reading ? '校验提案' : label}
          tooltip={
            reading
              ? '检查节点与操作并显示差异'
              : inConversation
                ? '只填入空白 DSH 草稿，由你确认发送'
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
