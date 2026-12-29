import { Children, isValidElement, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { Check, ChevronDown, Search } from 'lucide-react'
import { AgentIcon } from './context-help'
import './choice-select.css'

type Props = {
  value?: string | number | null
  onValueChange: (value: string) => void
  'aria-label'?: string
  'data-tip'?: string
  id?: string
  className?: string
  disabled?: boolean
  required?: boolean
  placeholder?: string
  searchable?: boolean
  children: ReactNode
}

type Item = { key: string; text: string; disabled?: boolean; agent?: string }

// Treat option elements as data. No native picker or duplicate hidden select.
function optionsOf(children: ReactNode) {
  const items: Item[] = []
  Children.forEach(children, (child) => {
    if (
      !isValidElement<{
        value?: string | number
        children?: ReactNode
        disabled?: boolean
        'data-agent'?: string
      }>(child)
    )
      return
    const { value, disabled, children: label } = child.props
    const text = Children.toArray(label).join('') || String(value ?? '')
    items.push({ key: String(value ?? text), text, disabled, agent: child.props['data-agent'] })
  })
  return items
}

export function ChoiceSelect({
  value,
  onValueChange,
  disabled,
  required,
  children,
  'aria-label': label,
  'data-tip': tip,
  id,
  className = '',
  placeholder = '请选择',
  searchable,
}: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeKey, setActiveKey] = useState<string>()
  const uid = useId()
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const items = optionsOf(children)
  const selected = items.find((o) => o.key === String(value ?? ''))
  const filter = searchable ?? items.length > 8
  const q = query.trim().toLowerCase()
  const matches = q
    ? items.filter((o) => o.text.toLowerCase().includes(q) || o.key.toLowerCase().includes(q))
    : items
  const choices = matches.filter((o) => !o.disabled)
  const active = choices.find((o) => o.key === activeKey) ?? choices[0]
  const optionId = active ? uid + '-' + matches.indexOf(active) : undefined
  function toggle(on: boolean) {
    setQuery('')
    setActiveKey(selected?.key)
    setOpen(on)
  }
  function pick(item: Item) {
    if (disabled || item.disabled) return
    toggle(false)
    if (item.key !== selected?.key) onValueChange(item.key)
  }
  function navigate(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const index = active ? choices.indexOf(active) : 0
    if (e.key === 'Enter' || (e.key === ' ' && !filter)) {
      e.preventDefault()
      e.stopPropagation()
      if (active) pick(active)
      return
    }
    if (
      (filter && (e.key === 'Home' || e.key === 'End')) ||
      !['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)
    )
      return
    e.preventDefault()
    e.stopPropagation()
    if (!choices.length) return
    const last = choices.length - 1
    const next =
      {
        ArrowUp: index === 0 ? last : index - 1,
        ArrowDown: index === last ? 0 : index + 1,
        Home: 0,
        End: last,
        PageUp: Math.max(0, index - 6),
        PageDown: Math.min(last, index + 6),
      }[e.key] ?? 0
    setActiveKey(choices[next].key)
    const option = document.getElementById(uid + '-' + matches.indexOf(choices[next]))
    if (!filter) option?.focus({ preventScroll: true })
    option?.scrollIntoView({ block: 'nearest' })
  }
  const name = label || '选项'
  return (
    <Popover.Root open={open && !disabled} onOpenChange={toggle}>
      <Popover.Trigger asChild>
        <button
          type="button"
          role="combobox"
          aria-label={label}
          aria-required={required}
          aria-haspopup="listbox"
          aria-controls={open ? uid : undefined}
          aria-expanded={open}
          disabled={disabled}
          id={id}
          data-tip={tip ?? (name.startsWith('选择') ? name : '选择' + name)}
          data-value={selected?.key ?? ''}
          data-slot="select-trigger"
          className={'choice-trigger ' + className}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              e.stopPropagation()
              toggle(true)
            } else if (filter && e.key.length === 1 && e.key !== ' ' && !e.metaKey && !e.ctrlKey && !e.altKey) {
              e.preventDefault()
              toggle(true)
              setQuery(e.key)
            }
          }}
        >
          <span>
            {selected?.agent && <AgentIcon agent={selected.agent} />}
            {selected?.text ?? placeholder}
          </span>
          <ChevronDown aria-hidden />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="choice-popover"
          role="presentation"
          align="start"
          collisionPadding={8}
          sideOffset={5}
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            const focusTarget = search.current ?? list.current
            focusTarget?.focus({ preventScroll: true })
            if (optionId) document.getElementById(optionId)?.scrollIntoView({ block: 'nearest' })
          }}
          onKeyDown={navigate}
        >
          {filter && (
            <div className="choice-filter">
              <Search aria-hidden />
              <input
                ref={search}
                aria-label={'搜索' + name}
                placeholder="输入关键词筛选"
                autoComplete="off"
                role="searchbox"
                aria-controls={uid}
                aria-activedescendant={optionId}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setActiveKey(undefined)
                  if (list.current) list.current.scrollTop = 0
                }}
              />
            </div>
          )}
          <div
            ref={list}
            id={uid}
            tabIndex={-1}
            role="listbox"
            aria-label={name}
            className="choice-list pretty-scroll"
            aria-activedescendant={filter ? undefined : optionId}
          >
            {matches.map((item, i) => (
              <div
                key={item.key}
                id={uid + '-' + i}
                data-value={item.key}
                role="option"
                tabIndex={-1}
                aria-selected={selected === item}
                aria-disabled={item.disabled}
                data-active={active === item}
                data-tip={item.disabled ? item.text : '选择「' + item.text + '」'}
                onPointerMove={(e) => {
                  if (e.pointerType === 'mouse' && !item.disabled) setActiveKey(item.key)
                }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(item)}
              >
                <span>
                  {item.agent && <AgentIcon agent={item.agent} />}
                  {item.text}
                </span>
                {selected === item && <Check aria-hidden />}
              </div>
            ))}
            {!matches.length && <p role="status">{q ? '没有匹配项' : '暂无选项'}</p>}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
