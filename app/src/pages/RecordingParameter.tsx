import { useState } from 'react'
import { Braces, LockKeyhole } from 'lucide-react'
import { recordingInputPaths, recordingPathError } from '@dsh-workflow/shared'
import { ActionButton } from '@/components/action-button'
import { HelpTip } from '@/components/context-help'
import { ChoiceSelect } from '@/components/choice-select'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import type { RecorderStep } from '@/lib/recording'

type Props = {
  step: RecorderStep
  steps: RecorderStep[]
  update: (changes: Partial<RecorderStep>) => void
}

export function RecordingParameter({ step, steps, update }: Props) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const address = step.operation === 'navigate'
  const raw = address ? step.url : step.value
  const value = Array.isArray(raw) ? raw.join('\n') : String(raw ?? '')
  const [selection, select] = useState<[number, number]>()
  const field = address ? '页面地址' : Array.isArray(raw) ? '多个选项，每行一个' : '输入值'
  const paths = steps.flatMap((s) => {
    if (s.id === step.id) return []
    try {
      return recordingInputPaths([s])
    } catch {
      return []
    }
  })
  const error = recordingPathError(name)
  function change(text: string) {
    if (address) update({ url: text, network: undefined })
    else update({ value: Array.isArray(raw) ? text.split('\n') : text })
  }
  function insert() {
    if (error) return
    const ref = '{{input.' + name + '}}'
    const [from, to] = selection ?? (address ? [value.length, value.length] : [0, value.length])
    change(value.slice(0, from) + ref + value.slice(to))
    setOpen(false)
    setName('')
    select(undefined)
  }
  const props = {
    value,
    'aria-label': field,
    onSelect: (e: React.SyntheticEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const { selectionStart, selectionEnd } = e.currentTarget
      select(
        selectionStart !== null && selectionEnd !== null && selectionStart !== selectionEnd
          ? [selectionStart, selectionEnd]
          : undefined,
      )
    },
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      select(undefined)
      change(e.target.value)
    },
  }
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <span>{field}</span>
        <HelpTip
          label="脚本传参说明"
          text={
            address
              ? '选中网址中的路径或查询值再插入参数，保留目标域名。回放时会自动对参数编码。'
              : '选中文本后插入参数，未选择时替换整项。在工作流中由节点输入传值。密码等请标记为敏感输入并绑定凭据。'
          }
        />
        <ActionButton
          variant={open ? 'secondary' : 'ghost'}
          size="sm"
          className="ml-auto"
          label="插入脚本参数"
          tooltip="用运行时输入替换选中的文本，支持嵌套字段"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Braces aria-hidden />
          插入参数
        </ActionButton>
      </div>
      {Array.isArray(raw) ? (
        <textarea {...props} />
      ) : (
        <Input
          type="text"
          {...props}
          spellCheck={false}
          placeholder={address ? 'https://example.com/?q={{input.query}}' : '固定内容或 {{input.username}}'}
        />
      )}
      {open && (
        <div
          className="grid min-w-0 gap-2 rounded-md bg-muted p-2 text-xs"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              setOpen(false)
            }
            if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
              event.preventDefault()
              insert()
            }
          }}
        >
          {paths.length > 0 && (
            <ChoiceSelect
              aria-label="复用脚本参数"
              value={paths.includes(name) ? name : ''}
              data-tip="引用其他步骤中使用过的同一参数"
              onValueChange={setName}
            >
              <option value="">新建参数</option>
              {[...new Set(paths)].map((path) => (
                <option key={path} value={path}>
                  input.{path}
                </option>
              ))}
            </ChoiceSelect>
          )}
          <label className="flex min-w-0 items-center gap-1">
            <span className="font-mono text-muted-foreground">input.</span>
            <Input
              aria-label="脚本参数名"
              value={name}
              autoComplete="off"
              placeholder={address ? 'order.id' : 'user.name'}
              autoFocus
              onChange={(e) => setName(e.target.value.trim())}
              aria-invalid={!!name && !!error}
            />
          </label>
          {name && error && (
            <p className="text-destructive" role="alert">
              {error}
            </p>
          )}
          <Button size="sm" disabled={!!error} onClick={insert}>
            {selection ? '替换选中文本' : address ? '追加到网址末尾' : '替换输入值'}
          </Button>
        </div>
      )}
      {['fill', 'type'].includes(step.operation) && (
        <ActionButton
          label="标记为敏感输入"
          tooltip="清除原值，回放时临时输入，工作流中绑定凭据"
          size="sm"
          variant="outline"
          onClick={() => update({ sensitive: true, value: '[REDACTED]' })}
        >
          <LockKeyhole aria-hidden />
          标记为敏感输入
        </ActionButton>
      )}
    </div>
  )
}
