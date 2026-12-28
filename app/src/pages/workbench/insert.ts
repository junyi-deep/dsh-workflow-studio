import type { Connection, Edge, XYPosition } from '@xyflow/react'
import type { NodeDefinition, WorkflowNode } from '@/lib/types'
import { cardSize, checkConnection, names, ports, toEdge, type Drawing, type GraphNode } from './graph'

export type Placement = {
  screen: XYPosition
  point: XYPosition
  from?: Pick<Connection, 'source' | 'sourceHandle'>
  split?: Edge
  outputs?: { item: NodeDefinition; ports: string[] }
  via?: string
}
export function nextId(type: string) {
  return type.replace(/[^a-zA-Z0-9]/g, '_') + '_' + crypto.randomUUID().slice(0, 8)
}

function createNode(item: NodeDefinition, position: XYPosition, id: string): GraphNode {
  const node: WorkflowNode = {
    id,
    name: names[item.type] || item.name,
    type: item.type,
    position,
    config: item.defaultConfig,
    timeoutMs: item.type === 'browser-script' ? 120000 : 30000,
    retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' },
    onError: 'fail',
    risk: item.risk,
  }
  return { id, data: { node }, type: 'workflow', position, measured: cardSize(node), selected: true }
}

export function splitPorts(item: NodeDefinition, split: Edge, nodes: GraphNode[], catalog: NodeDefinition[]) {
  if (item.type === 'end' || item.category === 'trigger') return []
  const node = createNode(item, { x: 0, y: 0 }, '')
  const list = [...nodes, node]
  const from = { source: split.source, sourceHandle: split.sourceHandle ?? 'default' }
  if (checkConnection({ ...from, target: node.id, targetHandle: 'default' }, list, catalog)) return []
  return ports(node.data.node).filter(
    (sourceHandle) =>
      !checkConnection(
        { source: node.id, sourceHandle, target: split.target, targetHandle: split.targetHandle ?? 'default' },
        list,
        catalog,
      ),
  )
}

export function candidates(placement: Placement, nodes: GraphNode[], catalog: NodeDefinition[]) {
  const { from, split } = placement
  return catalog.filter((item) => {
    if (!item.available || item.type === 'retry') return false
    if (split) return !!splitPorts(item, split, nodes, catalog).length
    if (!from) return true
    const node = createNode(item, placement.point, '')
    return !checkConnection({ ...from, target: node.id, targetHandle: 'default' }, [...nodes, node], catalog)
  })
}

// A palette click can extend a chain without asking the user to reconnect
// both ends. Never guess between branches or rewrite a selected node.
export function paletteSplit(doc: Drawing) {
  const selected = doc.edges.filter((e) => e.selected)
  if (selected.length) return selected.length === 1 ? selected[0] : undefined
  const ends = new Set(doc.nodes.filter((n) => n.data.node.type === 'end').map((n) => n.id))
  const incoming = doc.edges.filter((e) => ends.has(e.target))
  return incoming.length === 1 ? incoming[0] : undefined
}

function clear<T extends { selected?: boolean }>(item: T) {
  return item.selected ? { ...item, selected: false } : item
}

export function insertNode(doc: Drawing, item: NodeDefinition, placement: Placement, ids: string[]): Drawing {
  const { from, split } = placement
  const point = { ...placement.point }
  let nodes = doc.nodes.map(clear)
  let edges = doc.edges.map(clear)
  const node = createNode(item, point, ids[0])
  node.data.node.config = structuredClone(item.defaultConfig)
  if (split) {
    const start = nodes.find((n) => n.id === split.source)!
    const end = nodes.find((n) => n.id === split.target)!
    const gap = end.position.x - start.position.x
    if (gap > 0 && split.targetHandle !== 'next') {
      const shift = Math.max(0, 576 - gap)
      point.x = start.position.x + (gap + shift) / 2
      point.y = (start.position.y + end.position.y) / 2
      if (shift)
        nodes = nodes.map((n) =>
          n.position.x >= end.position.x ? { ...n, position: { ...n.position, x: n.position.x + shift } } : n,
        )
    }
    edges = edges.map((e) =>
      e.id === split.id ? { ...e, target: node.id, targetHandle: 'default', type: 'default' } : e,
    )
    edges.push(
      toEdge({
        id: ids[1],
        source: node.id,
        sourceHandle: placement.via ?? 'default',
        target: split.target,
        targetHandle: split.targetHandle ?? 'default',
      }),
    )
  } else if (from) {
    edges.push(
      toEdge({
        ...from,
        sourceHandle: from.sourceHandle ?? 'default',
        id: ids[1],
        target: node.id,
        targetHandle: 'default',
      }),
    )
  }
  const size = cardSize(node.data.node)
  for (;;) {
    const hit = nodes.find((n) => {
      const { x, y } = n.position
      const other = cardSize(n.data.node)
      return (
        point.x < x + other.width + 12 &&
        point.x + size.width + 12 > x &&
        point.y < y + other.height + 12 &&
        point.y + size.height + 12 > y
      )
    })
    if (!hit) break
    point.y = hit.position.y + cardSize(hit.data.node).height + 36
  }
  return { ...doc, nodes: [...nodes, node], edges }
}

export function copySelection(nodes: GraphNode[], edges: Edge[], fields: Drawing['fields']) {
  const ids = new Set(nodes.map((n) => n.id))
  return {
    nodes,
    edges: edges.filter((e) => ids.has(e.source) && ids.has(e.target)),
    fields: Object.entries(fields).filter(([key]) => ids.has(key.split('/')[0])),
  }
}

export function pasteSelection(clip: ReturnType<typeof copySelection>, step: number) {
  const ids = new Map(clip.nodes.map((n) => [n.id, nextId(n.data.node.type)]))
  const copies: GraphNode[] = clip.nodes.map(({ id: old, position: at, data }) => {
    const id = ids.get(old)!
    const position = { x: at.x + 36 * step, y: at.y + 108 * step }
    const node = { ...structuredClone(data.node), id, name: data.node.name + ' 副本', position }
    return { id, type: 'workflow', position, data: { node }, measured: cardSize(node), selected: true }
  })
  const edges = clip.edges.map((e) => ({
    ...e,
    id: nextId('edge'),
    source: ids.get(e.source)!,
    target: ids.get(e.target)!,
    selected: false,
  }))
  const fields = Object.fromEntries(
    clip.fields.map(([key, value]) => {
      const sep = key.indexOf('/')
      return [ids.get(key.slice(0, sep))! + key.slice(sep), value]
    }),
  )
  return (doc: Drawing): Drawing => ({
    ...doc,
    fields: { ...doc.fields, ...fields },
    nodes: [...doc.nodes.map(clear), ...copies],
    edges: [...doc.edges.map(clear), ...edges],
  })
}
