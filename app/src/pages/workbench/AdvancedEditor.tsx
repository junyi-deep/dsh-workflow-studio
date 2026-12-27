import { useEffect, useRef, useState } from 'react'
import { CodeXml } from 'lucide-react'
import { ActionButton } from '@/components/action-button'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { problem } from './editor'

type Options = {
  title: string
  value: string
  language?: string
  apply: (value: string) => void
  validate?: (value: string) => unknown
}

export function AdvancedEditor(props: Options) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <ActionButton
        size="sm"
        variant="ghost"
        className="h-7 justify-self-end text-xs"
        label={'在高级编辑器中打开 · ' + props.title}
        tooltip={'在高级编辑器中打开' + props.title}
        onClick={() => setOpen(true)}
      >
        <CodeXml aria-hidden />
        在高级编辑器中打开
      </ActionButton>
      {open && <EditorDialog {...props} close={() => setOpen(false)} />}
    </>
  )
}

function EditorDialog({
  title,
  value,
  language = 'json',
  validate = JSON.parse,
  apply,
  close,
}: Options & { close: () => void }) {
  const root = useRef<HTMLDivElement>(null)
  const [initial] = useState(value)
  const [draft, setDraft] = useState(value)
  const [editor, setEditor] = useState<ReturnType<typeof import('./monaco').mount>>()
  const [error, setError] = useState('')
  useEffect(() => {
    let disposed = false
    let mounted: typeof editor
    import('./monaco')
      .then((module) => {
        if (!root.current || disposed) return
        mounted = module.mount(root.current, title, language, initial, setDraft)
        setEditor(mounted)
      })
      .catch(() => {
        if (!disposed) setError('编辑器加载失败，请关闭此窗口后使用普通文本框。')
      })
    return () => {
      disposed = true
      mounted?.dispose()
    }
  }, [initial, title, language])
  const commit = (format: boolean) => {
    setError('')
    try {
      if (language === 'json') {
        const parsed = validate(draft)
        if (format) {
          editor?.write(parsed === undefined ? '' : JSON.stringify(parsed, null, 2))
          return
        }
      }
      apply(draft)
      close()
    } catch (cause) {
      setError(cause instanceof SyntaxError ? 'JSON 格式无效，请检查引号、逗号和括号。' : problem(cause))
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent className="sm:max-w-4xl" onOpenAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{title} · 高级编辑器</DialogTitle>
          <DialogDescription>应用后回到表单。关闭窗口会放弃本次编辑。</DialogDescription>
        </DialogHeader>
        {!editor && !error && (
          <p role="status" className="muted">
            加载本地编辑器…
          </p>
        )}
        <div ref={root} className="h-[55dvh] min-h-40 min-w-0 overflow-hidden rounded-lg border" />
        {error && (
          <p className="graph-error" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          {language === 'json' && (
            <Button
              size="sm"
              variant="outline"
              className="sm:mr-auto"
              disabled={!editor}
              onClick={() => commit(true)}
            >
              格式化 JSON
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={close}>
            取消
          </Button>
          <Button size="sm" disabled={!editor} onClick={() => commit(false)}>
            应用到表单
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
