import { ChoiceSelect } from '@/components/choice-select'
import { useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from './ui/button'
import { Dialog, DialogTitle, DialogDescription, DialogContent, DialogHeader, DialogFooter } from './ui/dialog'
import type { WorkflowRecord } from '@/lib/types'

export function Pager({
  page,
  total,
  size,
  go,
}: {
  page: number
  total: number
  size: number
  go: (n: number) => void
}) {
  const pages = Math.max(1, Math.ceil(total / size))
  return (
    <div className="pager">
      <span>共 {total} 条</span>
      <div className="toolbar">
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="上一页"
          disabled={page <= 1}
          onClick={() => go(page - 1)}
        >
          <ChevronLeft />
        </Button>
        <span>
          {page} / {pages}
        </span>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="下一页"
          disabled={page >= pages}
          onClick={() => go(page + 1)}
        >
          <ChevronRight />
        </Button>
      </div>
    </div>
  )
}
export function Confirmation({
  title,
  triggerId,
  description,
  confirm,
  close,
  act,
  children,
  danger = false,
  disabled = false,
}: {
  title: string
  triggerId?: string
  description: string
  confirm: string
  close: () => void
  act: () => Promise<unknown>
  children?: ReactNode
  danger?: boolean
  disabled?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <DialogContent
        onCloseAutoFocus={(event) => {
          const trigger = triggerId && document.getElementById(triggerId)
          if (!trigger) return
          event.preventDefault()
          trigger.focus({ preventScroll: true })
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
        {error && (
          <div className="notice problem" role="alert">
            {error}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            disabled={disabled || busy}
            variant={danger ? 'destructive' : 'default'}
            onClick={async () => {
              setBusy(true)
              try {
                await act()
                close()
              } catch (e) {
                setError((e as Error).message)
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? '正在处理…' : confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
export function WorkflowSelect({
  records,
  value,
  change,
  placeholder = '全部工作流',
  label = '选择工作流',
}: {
  records: WorkflowRecord[]
  value: string
  change: (id: string) => void
  placeholder?: string
  label?: string
}) {
  return (
    <ChoiceSelect value={value} onValueChange={change} aria-label={label} data-tip={label}>
      <option value="">{placeholder}</option>
      {records.map((w) => (
        <option key={w.id} value={w.id}>
          {w.definition.name}
        </option>
      ))}
    </ChoiceSelect>
  )
}
