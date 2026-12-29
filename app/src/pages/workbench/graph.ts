import { MarkerType, type Connection, type Edge, type Node } from '@xyflow/react'
import {
  workflowDefinitionSchema,
  fieldProblem,
  downstreamConflict,
  switchPorts,
  type DataField,
} from '@dsh-workflow/shared'
import { capability } from './node-capability'
import type { NodeDefinition, NodeRun, WorkflowDefinition, WorkflowEdge, WorkflowNode } from '@/lib/types'

export type Definition = WorkflowDefinition & { exampleInput?: unknown }
export type GraphNode = Node<
  {
    node: WorkflowNode
    category?: string
    record?: NodeRun
    inspect?: boolean
    invalid?: boolean
    legacyEndOutput?: boolean
  },
  'workflow'
>
export type Drawing = {
  meta: Omit<Definition, 'nodes' | 'edges'>
  nodes: GraphNode[]
  edges: Edge[]
  // Keep invalid JSON in the document until the user fixes it, even across selections.
  fields: Record<string, string>
}
export type Issue = { nodeId?: string; edgeId?: string; code?: string; message: string; path?: string }
export type Inspection = { valid: boolean; errors: Issue[]; warnings: Issue[]; risks: string[]; plan: string[] }
export type Field = {
  title?: string
  description?: string
  type?: string | string[]
  enum?: (string | number)[]
  default?: unknown
  minimum?: number
  maximum?: number
  'x-resource'?: 'credentials' | 'workflows' | 'models' | 'agents' | 'skills' | 'parents'
}
export type Schema = { properties?: Record<string, Field>; required?: string[] }
export const categories: Record<string, string> = {
  trigger: '触发器',
  logic: '逻辑处理',
  data: '数据处理',
  control: '流程控制',
  integration: '外部服务',
  browser: '浏览器',
  ai: '人工智能',
  code: '代码执行',
}
export const names: Record<string, string> = {
  'manual-trigger': '手动触发',
  'interval-trigger': '间隔触发',
  'schedule-trigger': '定时触发',
  'event-trigger': '事件触发',
  'file-trigger': '文件变更',
  'webhook-trigger': 'Webhook 触发',
  template: '模板渲染',
  filter: '筛选数据',
  map: '映射数据',
  merge: '合并数据',
  json: 'JSON 处理',
  csv: 'CSV 处理',
  if: '条件判断',
  switch: '多路分支',
  loop: '遍历数组',
  while: '条件循环',
  for: '计次循环',
  break: '跳出循环',
  continue: '继续循环',
  join: '汇合分支',
  parallel: '并行处理',
  delay: '延时',
  wait: '等待信号',
  end: '结束',
  'human-approval': '人工审批',
  'error-handler': '处理异常',
  'data-transform': '数据转换',
  'file-write': '写入文件',
  'file-read': '读取文件',
  sqlite: 'SQLite 查询',
  'knowledge-search': '知识检索',
  http: 'HTTP 请求',
  subworkflow: '调用子流程',
  'ai-decision': 'AI 判断',
  model: '模型对话',
  agent: '智能体',
  skill: '调用技能',
  browser: '浏览器操作',
  'browser-script': '浏览器脚本',
  'code-javascript': 'JavaScript 脚本',
  'code-typescript': 'TypeScript 脚本',
  'code-python': 'Python 脚本',
  ...Object.fromEntries(
    Object.entries({
      open: '打开网页',
      navigate: '跳转网址',
      click: '点击元素',
      'double-click': '双击元素',
      type: '模拟键入',
      fill: '填写表单',
      select: '下拉选择',
      check: '勾选元素',
      wait: '等待页面',
      screenshot: '网页截图',
      'extract-text': '提取文本',
      'extract-elements': '提取元素',
      evaluate: '执行页面脚本',
      scroll: '滚动页面',
      'upload-file': '上传文件',
      'download-file': '下载文件',
      'close-page': '关闭标签页',
    }).map(([key, value]) => ['browser-' + key, value]),
  ),
}

// Keep one entry and exit stable. Workflows with several triggers or branch
// endings can still remove their additional endpoints independently.
export function boundaryIds(nodes: GraphNode[]) {
  const entries = nodes.filter((n) => n.data.node.type.endsWith('-trigger'))
  const exits = nodes.filter((n) => n.data.node.type === 'end')
  const start = entries.find((n) => n.id === 'start') ?? entries[0]
  const end = exits.find((n) => n.id === 'end') ?? exits[0]
  return new Set([start?.id, end?.id].filter((id) => id !== undefined))
}

export const portTitles: Record<string, string> = Object.assign(Object.create(null), {
  true: '是',
  false: '否',
  loop: '循环',
  done: '完成',
  approved: '通过',
  rejected: '拒绝',
  error: '错误',
  default: '默认',
})

export function ports(node: WorkflowNode) {
  let outputs = ['default']
  if (node.type === 'if') outputs = ['true', 'false']
  else if (['loop', 'while', 'for'].includes(node.type)) outputs = ['loop', 'done']
  else if (node.type === 'human-approval') outputs = ['approved', 'rejected']
  else if (node.type === 'switch') outputs = [...switchPorts(node.config.cases).names, 'default']
  if (node.onError === 'error-branch') outputs.push('error')
  return [...new Set(outputs)]
}

// Keep invalid imported graphs editable without silently dropping an existing path.
export function inspectDownstream({ nodes, edges }: Pick<Drawing, 'nodes' | 'edges'>): Issue[] {
  const outgoing = new Map<string, Edge[]>()
  for (const edge of edges) {
    const list = outgoing.get(edge.source)
    if (list) list.push(edge)
    else outgoing.set(edge.source, [edge])
  }
  const issues: Issue[] = []
  for (const {
    data: { node },
  } of nodes) {
    const links = outgoing.get(node.id)
    if (!links || links.length < 2) continue
    const problem = downstreamConflict(node, links)
    if (problem)
      issues.push({
        code: 'MULTIPLE_DOWNSTREAM',
        nodeId: node.id,
        edgeId: problem.edgeId,
        message: '「' + (node.name || node.id) + '」' + problem.message,
      })
  }
  return issues
}

export function occupiedOutput(
  node: WorkflowNode,
  handle: string | null | undefined,
  edges: readonly { id?: string; source: string; sourceHandle?: string | null }[],
  ignore?: string | null,
) {
  const source = node.id
  const links = edges.filter((e) => e.source === source && (!ignore || e.id !== ignore))
  return downstreamConflict(node, [...links, { source, sourceHandle: handle }])?.message
}

export function checkConnection(link: Connection, nodes: GraphNode[], catalog: NodeDefinition[]) {
  const left = nodes.find((n) => n.id === link.source)?.data.node
  const right = nodes.find((n) => n.id === link.target)?.data.node
  if (!left || !right) return '请选择连线两端的节点'
  if (left.id === right.id) return '不能将节点连接到自身'
  if (left.type === 'end') return '结束节点不能再连接下游节点'
  const from = catalog.find((n) => n.type === left.type)
  const to = catalog.find((n) => n.type === right.type)
  if (!from || !to) return '尚未加载节点定义'
  const output = link.sourceHandle ?? 'default'
  if (!ports(left).includes(output)) return '此输出端口不存在，请检查分支设置'
  const out =
    from.outputs.find((p) => p.name === output)?.type ??
    (left.type === 'switch' || (output === 'error' && left.onError === 'error-branch') ? 'any' : undefined)
  const input = to.inputs.find((p) => p.name === (link.targetHandle ?? 'default'))?.type
  if (!out || !input) return '节点没有匹配的端口，请检查分支设置'
  if (left.bindings?.outputs?.length || right.bindings?.inputs?.length) return ''
  if (left.type === 'loop' && output === 'loop' && right.type === 'map') return ''
  if (!['any', 'json', 'trigger'].includes(out) && !['any', 'json'].includes(input) && input !== out) {
    return '端口类型不兼容：' + from.name + ' 输出 ' + out + '，' + to.name + ' 需要 ' + input
  }
  return ''
}

export function parseDefinition(value: unknown): Definition {
  const result = workflowDefinitionSchema.safeParse(value)
  if (!result.success) {
    throw new Error(
      result.error.issues
        .map((issue) => issue.path.join('.') + ' · ' + issue.message)
        .slice(0, 3)
        .join('，'),
    )
  }
  const definition = result.data as Definition
  if (value && typeof value === 'object' && 'exampleInput' in value) definition.exampleInput = value.exampleInput
  const ids = new Set(definition.nodes.map((node) => node.id))
  if (ids.size !== definition.nodes.length) throw new Error('nodes 存在重复的节点 ID')
  if (new Set(definition.edges.map((edge) => edge.id)).size !== definition.edges.length)
    throw new Error('edges 存在重复的连线 ID')
  const dangling = definition.edges.find((edge) => !ids.has(edge.source) || !ids.has(edge.target))
  if (dangling) throw new Error('连线 ' + dangling.id + ' 指向不存在的节点')
  return definition
}

export function toEdge(edge: WorkflowEdge): Edge {
  return {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.sourceHandle,
    targetHandle: edge.targetHandle,
    label: edge.condition || undefined,
    type: edge.targetHandle === 'next' ? 'smoothstep' : 'default',
    markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--graph-line)', width: 17, height: 17 },
    labelStyle: { fontSize: 10, fill: 'var(--foreground)' },
    labelBgStyle: { fill: 'var(--card)' },
  }
}
export function cardSize(node: WorkflowNode) {
  return { width: 186, height: Math.max(68, 16 + ports(node).length * 23) }
}
export function drawing(definition: Definition, fields: Record<string, string> = {}): Drawing {
  const { nodes, edges, ...meta } = definition
  const sources = new Set(edges.map((edge) => edge.source))
  return {
    meta,
    fields,
    nodes: nodes.map((node) => ({
      id: node.id,
      type: 'workflow',
      position: node.position,
      measured: cardSize(node),
      data: { node, legacyEndOutput: node.type === 'end' && sources.has(node.id) },
    })),
    edges: edges.map(toEdge),
  }
}
export function asDefinition({ meta, nodes, edges }: Drawing): Definition {
  return {
    ...meta,
    nodes: nodes.map((n) => ({ ...n.data.node, position: n.position })),
    edges: edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      sourceHandle: edge.sourceHandle ?? undefined,
      targetHandle: edge.targetHandle ?? undefined,
      condition: typeof edge.label === 'string' ? edge.label : undefined,
    })),
  }
}

// Translate a group as a unit. Neither arranging a selection nor pasting a
// fragment should move any of the cards that were already on the canvas.
export function clearOf(group: GraphNode[], fixed: GraphNode[]) {
  if (!fixed.length || !group.length) return group
  const boxes = fixed.map((n) => ({ ...n.position, ...cardSize(n.data.node) }))
  const blocked: [number, number][] = []
  for (const n of group) {
    const { x, y } = n.position
    const { width, height } = cardSize(n.data.node)
    for (const b of boxes) {
      if (x + width + 16 <= b.x || b.x + b.width + 16 <= x || b.y + b.height + 24 <= y) continue
      blocked.push([b.y - y - height - 24, b.y + b.height + 24 - y])
    }
  }
  let dy = 0
  for (const [lo, hi] of blocked.sort(([a], [b]) => a - b)) {
    if (lo >= dy) break
    dy = Math.max(hi, dy)
  }
  return dy ? group.map((n) => ({ ...n, position: { x: n.position.x, y: n.position.y + dy } })) : group
}

export function autoArrange(doc: Drawing, maxColumns = 0, selectionOnly = false): Drawing {
  const moving = selectionOnly ? doc.nodes.filter((n) => n.selected) : doc.nodes
  if (moving.length < 2) return doc
  const partial = moving.length < doc.nodes.length
  const origin = partial
    ? { x: Math.min(...moving.map((n) => n.position.x)), y: Math.min(...moving.map((n) => n.position.y)) }
    : { x: 80, y: 60 }
  const incoming = new Map(doc.nodes.map((n) => [n.id, 0]))
  const outgoing = new Map<string, string[]>()
  for (const edge of doc.edges) {
    if (edge.targetHandle === 'next') continue
    incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1)
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge.target])
  }
  const roots = doc.nodes.filter((n) => incoming.get(n.id) === 0).map((n) => n.id)
  const levels = new Map(roots.map((id) => [id, 0]))
  for (const id of roots) {
    for (const target of outgoing.get(id) ?? []) {
      levels.set(target, Math.max(levels.get(target) ?? 0, (levels.get(id) ?? 0) + 1))
      incoming.set(target, incoming.get(target)! - 1)
      if (!incoming.get(target)) roots.push(target)
    }
  }
  // Keep siblings in port order. At joins use the mean of incoming rows
  // so branches need not cross when a workflow is imported in reverse order.
  const rows = new Map<string, number>()
  const incomingEdges = new Map<string, Edge[]>()
  const columns = new Map<number, GraphNode[]>()
  const outputs = new Map(doc.nodes.map((n) => [n.id, ports(n.data.node)]))
  for (const edge of doc.edges) {
    if (edge.targetHandle === 'next') continue
    const links = incomingEdges.get(edge.target) ?? []
    links.push(edge)
    incomingEdges.set(edge.target, links)
  }
  for (const node of moving) {
    const level = levels.get(node.id) ?? 0
    const column = columns.get(level) ?? []
    column.push(node)
    columns.set(level, column)
  }
  const positions = new Map<string, { x: number; y: number }>()
  const gap = 76
  const height = (column: GraphNode[]) => column.reduce((sum, n) => sum + cardSize(n.data.node).height + gap, 0)
  // Rank against the full graph, then compress unselected ranks. Each band
  // includes whole branch columns and leaves room for the return connection.
  const ordered = [...columns].sort(([a], [b]) => a - b)
  const limit = maxColumns > 0 ? maxColumns : ordered.length
  let bandTop = origin.y
  let bandHeight = 0
  for (const [index, [level, column]] of ordered.entries()) {
    if (index % limit === 0) {
      bandTop += bandHeight
      bandHeight = Math.max(...ordered.slice(index, index + limit).map(([, list]) => height(list)))
    }
    const score = (node: GraphNode) => {
      const inputs = incomingEdges.get(node.id) ?? []
      if (!level || !inputs.length) return node.position.y
      return (
        inputs.reduce((sum, edge) => {
          const names = outputs.get(edge.source) ?? []
          const port = names.indexOf(edge.sourceHandle ?? 'default')
          return sum + (rows.get(edge.source) ?? 0) + (port - (names.length - 1) / 2) * 2
        }, 0) / inputs.length
      )
    }
    column.sort((a, b) => score(a) - score(b) || a.position.y - b.position.y)
    let top = bandTop + (bandHeight - height(column)) / 2
    for (const n of column) {
      const h = cardSize(n.data.node).height
      positions.set(n.id, { x: origin.x + (index % limit) * 286, y: top })
      rows.set(n.id, top + h / 2)
      top += h + gap
    }
  }
  const fixed = partial ? doc.nodes.filter((n) => !n.selected) : []
  const arranged = clearOf(
    moving.map((n) => ({ ...n, position: positions.get(n.id)! })),
    fixed,
  )
  if (moving.every((n, i) => n.position.x === arranged[i].position.x && n.position.y === arranged[i].position.y))
    return doc
  const byId = new Map(arranged.map((n) => [n.id, n]))
  return { ...doc, nodes: doc.nodes.map((n) => byId.get(n.id) ?? n) }
}

function checkFields(fields: DataField[] = [], depth = 0): string | undefined {
  for (const field of fields) {
    const issue =
      fieldProblem(field, fields, false, depth) || (field.fields && checkFields(field.fields, depth + 1))
    if (issue) return issue
  }
}

export function inspectDrawing(doc: Drawing, catalog: NodeDefinition[]): Issue[] {
  const issues = inspectDownstream(doc)
  if (!doc.meta.name.trim()) issues.push({ message: '请先填写工作流名称' })
  if (!doc.nodes.length) issues.push({ message: '先添加一个节点再运行' })
  const connected = new Set(doc.edges.flatMap((edge) => [edge.source, edge.target]))
  for (const {
    data: { node },
  } of doc.nodes) {
    const add = (message: string) =>
      issues.push({ message: (node.name || node.id) + ' · ' + message, nodeId: node.id })
    const definition = catalog.find((item) => item.type === node.type)
    if (node.type === 'switch') {
      const { errors } = switchPorts(node.config.cases)
      for (const message of errors) add(message)
      if (!errors.length) {
        const configured = new Set(ports(node))
        const orphan = doc.edges.find(
          (edge) => edge.source === node.id && !configured.has(edge.sourceHandle || 'default'),
        )
        if (orphan) add('出口「' + orphan.sourceHandle + '」已移除，请在下游连线中断开原连接或恢复出口')
      }
    }
    if (doc.nodes.length > 1 && !connected.has(node.id)) {
      const guide = node.type.endsWith('-trigger')
        ? '请连接下游节点'
        : node.type === 'end'
          ? '请连接上游节点'
          : '请连线或删除此节点'
      issues.push({
        code: 'ORPHAN_NODE',
        nodeId: node.id,
        message: '「' + (node.name || node.id) + '」未连接，' + guide,
      })
    }
    if (!definition?.available) add(definition ? capability(definition).reason : '找不到此节点的定义')
    if (Object.keys(doc.fields).some((key) => key.startsWith(node.id + '/'))) add('请修正无效的 JSON 配置')
    if (!node.name.trim()) add('请填写节点名称')
    const issue = checkFields(node.bindings?.inputs) || checkFields(node.bindings?.outputs)
    if (issue) add(issue)
    const schema = definition?.configSchema as Schema | undefined
    for (const key of schema?.required ?? []) {
      const value = node.config[key]
      if (value == null || (typeof value === 'string' && !value.trim()))
        add('缺少' + (schema?.properties?.[key]?.title || key))
    }
  }
  return issues
}

export function preferRecord(records: NodeRun[]) {
  return (
    records.find((r) => r.state === 'WAITING') ??
    records.find((r) => r.state === 'FAILED') ??
    records.filter((r) => r.state !== 'SKIPPED').at(-1) ??
    records.at(-1)
  )
}

export function overlaps(nodes: GraphNode[]) {
  const boxes = nodes
    .map(({ position, data }) => ({ ...position, ...cardSize(data.node) }))
    .sort((a, b) => a.x - b.x)
  return boxes.some((a, i) => {
    for (let j = i + 1; j < boxes.length && boxes[j].x < a.x + a.width; j++) {
      const b = boxes[j]
      if (a.y < b.y + b.height && b.y < a.y + a.height) return true
    }
    return false
  })
}

export function arrangeProposal(definition: WorkflowDefinition) {
  const graph = drawing(definition)
  return overlaps(graph.nodes) ? asDefinition(autoArrange(graph)) : definition
}
