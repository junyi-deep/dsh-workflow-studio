// The editor supplies React Flow edges, including a provisional edge without an ID.
// Persisted definitions omit the default handle. Both must consume the same slot.
type Outgoing = { id?: string; source: string; sourceHandle?: string | null }
type Source = { id: string; type: string; onError?: string }
type Conflict = { edgeId?: string; sourceHandle: string; message: string }
const branching = new Set(['if', 'switch', 'loop', 'while', 'for', 'human-approval', 'humanapproval'])

export function downstreamConflict(node: Source, edges: readonly Outgoing[]): Conflict | undefined {
  const kind = node.type
    .trim()
    .toLowerCase()
    .replace(/[_.\s]+/g, '-')
  const seen = new Set<string>()
  for (const edge of edges) {
    if (edge.source !== node.id) continue
    const handle = edge.sourceHandle || 'default'
    if (kind === 'parallel' && handle === 'default') continue
    const error = handle === 'error' && node.onError === 'error-branch'
    const slot = error || branching.has(kind) ? handle : 'default'
    if (seen.has(slot)) {
      const message = error
        ? '错误出口只能连接一个下游，请先断开原连线或接入「并行处理」。'
        : branching.has(kind)
          ? '同一分支出口只能连接一个下游，请改用其他出口或接入「并行处理」。'
          : '普通节点只能连接一个下游。按条件分流请插入「条件判断」或「多路分支」，同时执行请插入「并行处理」。'
      return { edgeId: edge.id, sourceHandle: handle, message }
    }
    seen.add(slot)
  }
}

// Case names belong to the definition. The catalog only advertises the indexed defaults.
export function switchPorts(cases: unknown): { names: string[]; errors: string[] } {
  const names = new Set<string>()
  const errors: string[] = []
  if (!Array.isArray(cases) || !cases.length || cases.length > 20) {
    return { names: [], errors: ['请设置 1 至 20 个分支'] }
  }
  for (const [index, item] of cases.entries()) {
    if (
      !item ||
      typeof item !== 'object' ||
      (!Object.hasOwn(item, 'value') && !(typeof item.when === 'string' && item.when.trim()))
    ) {
      errors.push('第 ' + (index + 1) + ' 个分支缺少匹配值或条件')
      continue
    }
    const name = item.branch ?? 'case' + index
    if (typeof name !== 'string' || !name.trim() || name !== name.trim() || name === 'error' || name === 'default')
      errors.push('分支出口名称不能为空、带首尾空格或使用保留名称 default、error')
    else if (names.has(name)) errors.push('分支出口「' + name + '」重复')
    else names.add(name)
  }
  return { names: [...names], errors }
}
