import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AtSign, Box, Check, CornerDownLeft, Crosshair, Workflow, X } from 'lucide-react'
import { toast } from 'sonner'
import { ActionButton } from '@/components/action-button'
import { Textarea } from '@/components/ui/textarea'
import { useApiData } from '@/hooks/use-api'
import { api, ApiError } from '@/lib/api'
import type { WorkflowRecord, NodeDefinition, WorkflowDefinition, WorkflowNode } from '@/lib/types'
import { categories, names } from './graph'
import './copilot-mentions.css'

type Outline = {
  id: string
  version: number
  name: string
  nodes: Pick<WorkflowNode, 'type' | 'id' | 'name'>[]
}
type Reference = {
  kind: 'workflow' | 'node' | 'type'
  workflowId?: string
  version?: number
  nodeId?: string
  nodeType?: string
}
export type Mention = {
  ref: Reference
  title: string
  detail: string
  token: string
  group: '当前画布' | '工作流' | '已保存节点' | '节点类型'
}
const groups = ['全部', '当前画布', '工作流', '已保存节点', '节点类型'] as const
const keyOf = (entry: Mention) => JSON.stringify(entry.ref)
type Range = { start: number; end: number; query: string }
type Props = {
  graph?: WorkflowDefinition
  currentId?: string
  focusedId?: string
  value: string
  setValue: (s: string) => void
  items: Mention[]
  change: (items: Mention[]) => void
  submit: () => void
  locked: boolean
}
function matches(text: string, query: string) {
  const haystack = text.toLowerCase()
  return query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((word) => haystack.includes(word))
}

// Keep the popup outside scrollable designer panels. Align to the composer
// on resize, scroll, virtual keyboard changes and chip wraps.
function useMenuPosition(anchor: React.RefObject<HTMLDivElement | null>, open: boolean) {
  const [position, setPosition] = useState<React.CSSProperties>()
  useLayoutEffect(() => {
    const element = anchor.current
    if (!open || !element) return
    const place = () => {
      const r = element.getBoundingClientRect()
      const viewport = window.visualViewport
      const top = viewport?.offsetTop ?? 0
      const bottom = top + (viewport?.height ?? innerHeight)
      const width = Math.min(innerWidth - 20, 460, Math.max(310, r.width))
      const left = Math.max(10, Math.min(r.left, innerWidth - width - 10))
      const above = r.top - top >= bottom - r.bottom
      const height = Math.min(354, (above ? r.top - top : bottom - r.bottom) - 14)
      setPosition({
        left,
        width,
        maxHeight: Math.max(112, height),
        ...(above ? { bottom: innerHeight - r.top + 6 } : { top: r.bottom + 6 }),
      })
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(element)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    window.visualViewport?.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      window.visualViewport?.removeEventListener('resize', place)
    }
  }, [anchor, open])
  return position
}

// A hot-updated DSH client may still talk to the pre-0.1.8 runtime.
async function outlines(): Promise<Outline[]> {
  try {
    return await api('/copilot/library')
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error
    const workflows = await api<WorkflowRecord[]>('/workflows')
    return workflows.map((w) => ({
      id: w.id,
      version: w.version,
      name: w.definition.name,
      nodes: w.definition.nodes.map(({ id, type, name }) => ({ id, type, name })),
    }))
  }
}
export function CopilotMentions({
  graph,
  currentId,
  focusedId,
  value,
  setValue,
  items,
  change,
  submit,
  locked,
}: Props) {
  const field = useRef<HTMLTextAreaElement>(null)
  const nextCaret = useRef<number | null>(null)
  // Apply the insertion caret before the browser accepts the next keystroke.
  // Deferring until an animation frame can split fast input around the cursor.
  useLayoutEffect(() => {
    const cursor = nextCaret.current
    if (cursor === null) return
    nextCaret.current = null
    field.current?.focus()
    field.current?.setSelectionRange(cursor, cursor)
  })
  const host = useRef<HTMLDivElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [range, show] = useState<Range>()
  const [group, filter] = useState<(typeof groups)[number]>('全部')
  const [active, highlight] = useState(0)
  const open = !!range && !locked
  const pos = useMenuPosition(host, open)
  const listId = useId()
  const library = useApiData<Outline[]>(() => (open ? outlines() : Promise.resolve([])), [open])
  const types = useApiData<NodeDefinition[]>(() => api('/nodes'))
  const choices = useMemo(() => {
    if (!range) return []
    const result: Mention[] = []
    const add = (item: Mention) => {
      if (group !== '全部' && group !== item.group) return
      const r = item.ref
      if (
        matches([item.group, item.title, item.detail, r.nodeId, r.nodeType, r.workflowId].join(' '), range.query)
      )
        result.push(item)
    }
    const flows = library.data?.filter((w) => w.id !== currentId) ?? []
    function nodeOption(n: Outline['nodes'][number], flow?: Outline) {
      const source = flow ? flow.name + ' · v' + flow.version : '当前画布'
      const title = names[n.type] || n.type
      add({
        ref: { kind: 'node', nodeId: n.id, ...(flow ? { workflowId: flow.id, version: flow.version } : {}) },
        title: n.name,
        token: n.name + ' [' + n.id + ']',
        detail: [...new Set([source, title, n.id, n.type])].join(' · '),
        group: flow ? '已保存节点' : '当前画布',
      })
    }
    if (graph) {
      const focused = graph.nodes.find((n) => n.id === focusedId)
      if (focused) nodeOption(focused)
      add({
        ref: { kind: 'workflow' },
        title: graph.name,
        token: graph.name,
        detail: '当前工作流 · ' + graph.nodes.length + ' 个节点',
        group: '当前画布',
      })
      for (const node of graph.nodes) if (node !== focused) nodeOption(node)
    }
    for (const flow of flows)
      add({
        ref: { kind: 'workflow', workflowId: flow.id, version: flow.version },
        title: flow.name,
        token: flow.name,
        detail: '工作流 · v' + flow.version + ' · ' + flow.nodes.length + ' 个节点 · ' + flow.id.slice(0, 8),
        group: '工作流',
      })
    for (const type of types.data ?? []) {
      if (type.type === 'retry' || (type.category === 'browser' && type.type !== 'browser-script')) continue
      const name = names[type.type] || type.name
      add({
        ref: { kind: 'type', nodeType: type.type },
        title: name,
        token: name,
        group: '节点类型',
        detail: [
          categories[type.category] || type.category,
          type.type,
          name !== type.name ? type.name : '',
          !type.available ? '暂不可用' : '',
        ]
          .filter(Boolean)
          .join(' · '),
      })
    }
    for (const flow of flows) for (const node of flow.nodes) nodeOption(node, flow)
    const q = range.query.trim().toLowerCase()
    if (q) {
      const rank = (item: Mention) =>
        [item.title, item.ref.nodeId, item.ref.nodeType].some((v) => v?.toLowerCase() === q)
          ? 0
          : item.title.toLowerCase().includes(q)
            ? 1
            : 2
      result.sort((a, b) => rank(a) - rank(b))
    }
    return result
  }, [range, group, graph, currentId, focusedId, library.data, types.data])
  const index = active < choices.length ? active : 0
  useEffect(() => {
    if (open) document.getElementById(listId + '-' + index)?.scrollIntoView({ block: 'nearest' })
  }, [index, listId, open, range, group])
  useEffect(() => {
    if (!open) return
    function outside(e: Event) {
      const target = e.target as Node
      if (!host.current?.contains(target) && !menu.current?.contains(target)) show(undefined)
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
    }
  }, [open])
  function inspect(input: HTMLTextAreaElement) {
    const end = input.selectionStart
    const before = input.value.slice(0, end)
    const start = before.lastIndexOf('@')
    const query = before.slice(start + 1)
    if (
      start < 0 ||
      input.selectionEnd !== end ||
      /[\n，。！？；]/.test(query) ||
      query.length > 90 ||
      /[a-z0-9_.+-]/i.test(before[start - 1] ?? '') ||
      items.some((i) => query.startsWith(i.token + ' '))
    ) {
      show(undefined)
      return
    }
    if (!range || start !== range.start) filter('全部')
    highlight(0)
    show({ start, end, query })
  }
  function replace(start: number, end: number, text: string) {
    const next = value.slice(0, start) + text + value.slice(end)
    if (next.length > 16000) {
      toast.error('输入内容过长，请缩短后再引用。')
      return false
    }
    nextCaret.current = start + text.length
    setValue(next)
    return true
  }
  function pick(item: Mention) {
    if (!range) return
    const already = items.find((i) => keyOf(i) === keyOf(item))
    if (!already && items.length >= 8) {
      toast.error('最多同时引用 8 项，请先移除一项。')
      return
    }
    let token = already?.token ?? item.token
    if (!already && items.some((i) => i.token === token))
      token += ' · ' + (item.ref.workflowId?.slice(0, 8) ?? item.group)
    if (!replace(range.start, range.end, '@' + token + ' ')) return
    if (!already) change([...items, { ...item, token }])
    show(undefined)
  }
  function openMenu() {
    if (open) {
      show(undefined)
      field.current?.focus()
      return
    }
    const start = field.current?.selectionStart ?? value.length
    const at = start > 0 && /[a-z0-9_.+-]/i.test(value[start - 1]) ? ' @' : '@'
    if (!replace(start, field.current?.selectionEnd ?? start, at)) return
    filter('全部')
    highlight(0)
    show({ start: start + at.length - 1, end: start + at.length, query: '' })
  }
  function remove(item: Mention) {
    change(items.filter((i) => i !== item))
    setValue(value.replaceAll('@' + item.token + ' ', '').replaceAll('@' + item.token, ''))
    show(undefined)
    field.current?.focus()
  }

  const initialLimit = 80
  return (
    <>
      <div className="mention-host" ref={host}>
        {items.length > 0 && (
          <div className="mention-pins pretty-scroll" aria-label="已引用的上下文">
            {items.map((item) => {
              return (
                <div key={keyOf(item)} className="mention-chip">
                  {item.ref.kind === 'workflow' ? <Workflow aria-hidden /> : <Box aria-hidden />}
                  <span data-tip={item.detail} tabIndex={0}>
                    {item.title}
                  </span>

                  <button
                    type="button"
                    aria-label={'移除引用 ' + item.title}
                    data-tip={'停止引用 ' + item.detail}
                    disabled={locked}
                    onClick={() => remove(item)}
                  >
                    <X aria-hidden />
                  </button>
                </div>
              )
            })}
          </div>
        )}
        <Textarea
          ref={field}
          aria-label="描述工作流需求"
          placeholder="输入需求，按 @ 引用工作流或节点…"
          aria-autocomplete="list"
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && choices.length ? listId + '-' + index : undefined}
          maxLength={16000}
          value={value}
          readOnly={locked}
          onChange={(e) => {
            const next = e.target.value
            const keep = items.filter((i) => !value.includes('@' + i.token) || next.includes('@' + i.token))
            if (keep.length !== items.length) change(keep)
            setValue(next)
            inspect(e.target)
          }}
          onClick={(e) => inspect(e.currentTarget)}
          onCompositionEnd={(e) => inspect(e.currentTarget)}
          onKeyUp={(e) => {
            if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) inspect(e.currentTarget)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (open && ['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Tab'].includes(e.key)) {
              if (e.key === 'Tab' && !choices.length) {
                show(undefined)
                return
              }
              e.preventDefault()
              e.stopPropagation()
              if (e.key === 'Escape') show(undefined)
              else if (e.key === 'Enter' || e.key === 'Tab') {
                if (choices[index]) pick(choices[index])
              } else if (choices.length)
                highlight(
                  (index + (e.key === 'ArrowDown' ? 1 : -1) + Math.min(initialLimit, choices.length)) %
                    Math.min(initialLimit, choices.length),
                )
              return
            }
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <ActionButton
          className="mention-open"
          label="引用工作流或节点"
          tooltip="输入 @ 快速搜索工作流和节点"
          size="icon-sm"
          variant="ghost"
          aria-expanded={open}
          disabled={locked}
          onClick={openMenu}
        >
          <AtSign aria-hidden />
        </ActionButton>
      </div>
      {open &&
        pos &&
        createPortal(
          <div className="mention-menu" style={pos} ref={menu} onMouseDown={(e) => e.preventDefault()}>
            <div className="mention-tabs pretty-scroll">
              {groups
                .filter((g) => g !== '当前画布' || graph)
                .map((g) => (
                  <button
                    type="button"
                    key={g}
                    aria-pressed={g === group}
                    data-tip={'筛选' + g + '引用'}
                    onClick={() => {
                      filter(g)
                      highlight(0)
                      field.current?.focus()
                    }}
                  >
                    {g}
                  </button>
                ))}
            </div>
            <div
              id={listId}
              className="mention-results pretty-scroll"
              role="listbox"
              aria-label="搜索工作流和节点"
            >
              {choices.slice(0, initialLimit).map((item, i) => (
                <button
                  type="button"
                  key={keyOf(item)}
                  role="option"
                  id={listId + '-' + i}
                  tabIndex={-1}
                  data-tip={'引用「' + item.title + '」 · ' + item.detail}
                  aria-selected={i === index}
                  onClick={() => pick(item)}
                >
                  <span className="mention-icon">
                    {item.ref.kind === 'workflow' ? (
                      <Workflow />
                    ) : item.ref.kind === 'type' ? (
                      <Box />
                    ) : (
                      <Crosshair />
                    )}
                  </span>
                  <span className="min-w-0">
                    <strong>{item.title}</strong>
                    <small>{item.detail}</small>
                  </span>
                  {items.some((e) => keyOf(e) === keyOf(item)) ? (
                    <Check aria-hidden />
                  ) : i === index ? (
                    <CornerDownLeft aria-hidden />
                  ) : null}
                </button>
              ))}
              {!choices.length && (
                <p role="status">
                  {library.loading || types.loading ? '正在搜索…' : '没有匹配项，试试名称、类型或节点 ID'}
                </p>
              )}
              {(library.error || types.error) && (
                <p role="alert">{library.error?.message || types.error?.message}</p>
              )}
            </div>
            <div className="mention-help">
              <span>
                {choices.length > initialLimit ? '前 80 项，请继续输入筛选' : choices.length + ' 个结果'}
              </span>
              <span>↑ ↓ 选择 ↵ 引用 Esc 退出</span>
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}
