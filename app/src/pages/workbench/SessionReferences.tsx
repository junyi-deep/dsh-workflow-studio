import { useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useApiData } from '@/hooks/use-api'
import { api } from '@/lib/api'
import type { NodeDefinition, WorkflowDefinition, WorkflowNode } from '@/lib/types'
import { categories, names } from './graph'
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
  group: '当前画布' | '工作流' | '已保存节点' | '节点类型'
}
const groups = ['全部', '当前画布', '工作流', '已保存节点', '节点类型'] as const
function matches(text: string, query: string) {
  const haystack = text.toLowerCase()
  return query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((word) => haystack.includes(word))
}

export function SessionReferences({
  graph,
  currentId,
  focusedId,
  insert,
  close,
}: {
  graph: WorkflowDefinition
  currentId?: string
  focusedId?: string
  insert: (refs: Reference[]) => void
  close: () => void
}) {
  const [query, search] = useState('')
  const [group, filter] = useState<(typeof groups)[number]>('全部')
  const [items, select] = useState<Mention[]>([])
  const library = useApiData<Outline[]>(() => api('/copilot/library'))
  const types = useApiData<NodeDefinition[]>(() => api('/nodes'))
  const choices = useMemo(() => {
    const result: Mention[] = []
    const add = (item: Mention) => {
      if (group !== '全部' && group !== item.group) return
      const r = item.ref
      if (matches([item.group, item.title, item.detail, r.nodeId, r.nodeType, r.workflowId].join(' '), query))
        result.push(item)
    }
    const flows = library.data?.filter((w) => w.id !== currentId) ?? []
    function nodeOption(n: Outline['nodes'][number], flow?: Outline) {
      const source = flow ? flow.name + ' · v' + flow.version : '当前画布'
      const title = names[n.type] || n.type
      add({
        ref: { kind: 'node', nodeId: n.id, ...(flow ? { workflowId: flow.id, version: flow.version } : {}) },
        title: n.name,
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
        detail: '当前工作流 · ' + graph.nodes.length + ' 个节点',
        group: '当前画布',
      })
      for (const node of graph.nodes) if (node !== focused) nodeOption(node)
    }
    for (const flow of flows)
      add({
        ref: { kind: 'workflow', workflowId: flow.id, version: flow.version },
        title: flow.name,
        detail: '工作流 · v' + flow.version + ' · ' + flow.nodes.length + ' 个节点 · ' + flow.id.slice(0, 8),
        group: '工作流',
      })
    for (const type of types.data ?? []) {
      if (type.type === 'retry' || (type.category === 'browser' && type.type !== 'browser-script')) continue
      const name = names[type.type] || type.name
      add({
        ref: { kind: 'type', nodeType: type.type },
        title: name,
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
    const q = query.trim().toLowerCase()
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
  }, [query, group, graph, currentId, focusedId, library.data, types.data])

  return (
    <div className="flex flex-col gap-2 min-h-0 flex-1 p-3">
      <input
        aria-label="搜索引用"
        placeholder="搜索节点名称、类型或 ID"
        className="rounded-md border p-2"
        value={query}
        onChange={(e) => search(e.target.value)}
      />
      <div className="flex flex-wrap gap-1">
        {groups.map((g) => (
          <Button key={g} variant={group === g ? 'secondary' : 'ghost'} size="sm" onClick={() => filter(g)}>
            {g}
          </Button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-auto pretty-scroll">
        {choices.map((item) => {
          const key = JSON.stringify(item.ref)
          const selected = items.find((i) => JSON.stringify(i.ref) === key)
          return (
            <button
              className="w-full rounded-md p-2 hover:bg-muted aria-pressed:bg-accent text-left"
              type="button"
              key={key}
              aria-pressed={!!selected}
              disabled={!selected && items.length >= 8}
              onClick={() => select(selected ? items.filter((i) => i !== selected) : [...items, item])}
            >
              {selected ? '✓ ' : ''}
              {item.title}
              <small className="block truncate text-muted-foreground">{item.detail}</small>
            </button>
          )
        })}
        {!choices.length && <p>没有匹配的引用</p>}
        {library.error && <p role="alert">无法读取已保存工作流</p>}
      </div>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="outline" onClick={close}>
          取消
        </Button>
        <Button size="sm" disabled={!items.length} onClick={() => insert(items.map((i) => i.ref))}>
          加入对话 · {items.length}/8
        </Button>
      </div>
    </div>
  )
}
