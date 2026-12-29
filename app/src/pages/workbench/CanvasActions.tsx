import { useState } from 'react'
import { AlignHorizontalDistributeCenter, ChevronDown, SquareDashedMousePointer } from 'lucide-react'
import { ActionButton } from '@/components/action-button'
import { HelpTip } from '@/components/context-help'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import './canvas-actions.css'

export type Arrange = (columns: number, onlySelection: boolean) => void

export function CanvasActions({
  selectMode,
  toggleMode,
  selected,
  onArrange,
  disabled,
  sequential,
}: {
  selectMode: boolean
  toggleMode: () => void
  selected: number
  onArrange: Arrange
  disabled?: boolean
  sequential?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [limit, setLimit] = useState('')
  const [draft, setDraft] = useState(limit)
  const invalid = !!draft && (!/^[1-9]\d*$/.test(draft) || Number(draft) > 9999)
  const partial = !sequential && selected > 1
  const hint = partial ? '仅排列选中的 ' + selected + ' 个节点' : '按执行顺序排列全部节点'
  function arrange(onlySelection: boolean) {
    if (disabled || invalid) return
    setLimit(draft)
    onArrange(Number(draft), onlySelection)
    setOpen(false)
  }
  return (
    <>
      <ActionButton
        variant="ghost"
        size="icon-sm"
        label="多选模式"
        aria-pressed={selectMode}
        tooltip={
          selectMode ? '点选增减节点或拖动空白处框选，Esc 退出' : '开启多选 · 也可按 Ctrl/⌘ 点选、Shift 拖动框选'
        }
        onClick={toggleMode}
      >
        <SquareDashedMousePointer aria-hidden />
      </ActionButton>
      <div className="arrange-tools">
        <ActionButton
          variant="ghost"
          size="icon-sm"
          label="自动布局"
          tooltip={hint + (limit ? ' · 每行最多 ' + limit + ' 个节点' : ' · 不限列数')}
          disabled={disabled}
          onClick={() => onArrange(Number(limit), partial)}
        >
          <AlignHorizontalDistributeCenter aria-hidden />
          {!!limit && (
            <span aria-hidden className="arrange-limit">
              {limit}
            </span>
          )}
        </ActionButton>
        <Popover
          open={open}
          onOpenChange={(next) => {
            setDraft(limit)
            setOpen(next)
          }}
        >
          <PopoverTrigger asChild>
            <ActionButton
              variant="ghost"
              size="icon-sm"
              label="排列设置"
              className="arrange-options"
              tooltip="设置每行最多节点数和排列范围"
              disabled={disabled}
            >
              <ChevronDown aria-hidden />
            </ActionButton>
          </PopoverTrigger>
          <PopoverContent
            aria-label="排列设置"
            side="top"
            align="center"
            sideOffset={12}
            collisionPadding={12}
            className="grid gap-3 w-64 max-w-[calc(100vw-24px)] p-3"
          >
            <form
              className="grid gap-3"
              onSubmit={(event) => {
                event.preventDefault()
                arrange(partial)
              }}
            >
              <div className="flex items-center gap-1.5 text-sm font-medium">
                每行最多节点数
                <HelpTip
                  label="换行规则"
                  text={
                    sequential
                      ? '从开始节点计数，按录制顺序换行，步骤与连接顺序不变。'
                      : '留空不限制列数。并行分支纵向排列。选中多个节点时只移动所选节点。'
                  }
                />
              </div>
              <Input
                aria-label="每行最多节点数"
                aria-invalid={invalid}
                inputMode="numeric"
                placeholder="不限"
                value={draft}
                onChange={(e) => setDraft(e.target.value.trim())}
              />
              <div className="flex gap-1">
                {['', '3', '5', '8'].map((n) => (
                  <Button
                    key={n}
                    type="button"
                    className="flex-1"
                    size="sm"
                    variant={draft === n ? 'secondary' : 'ghost'}
                    aria-pressed={draft === n}
                    onClick={() => setDraft(n)}
                  >
                    {n || '不限'}
                  </Button>
                ))}
              </div>
              {invalid && (
                <p className="text-xs text-destructive" role="alert">
                  输入 1 至 9999 的整数，或留空。
                </p>
              )}
              <div className="flex justify-end gap-2">
                {partial && (
                  <Button
                    size="sm"
                    type="button"
                    variant="outline"
                    disabled={invalid}
                    onClick={() => arrange(false)}
                  >
                    排列全部
                  </Button>
                )}
                <Button size="sm" type="submit" disabled={invalid}>
                  {partial ? '排列所选（' + selected + '）' : '排列全部'}
                </Button>
              </div>
            </form>
          </PopoverContent>
        </Popover>
      </div>
    </>
  )
}
