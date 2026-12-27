import type { WorkflowDefinition } from '@/lib/types'
import { redactDefinition } from '@/lib/workflow'
type Change = { field: string; from: unknown; to: unknown }
function compare(field: string, from: unknown, to: unknown, changes: Change[]) {
  if (Object.is(from, to)) return
  if ((from == null || typeof from === 'object') && (to == null || typeof to === 'object') && (from || to)) {
    const entries = (value: unknown): Record<string, unknown> =>
      Array.isArray(value) && ['节点', '连线'].includes(field)
        ? Object.fromEntries(value.map((item) => [item.id, item]))
        : ((value ?? {}) as Record<string, unknown>)
    const a = entries(from),
      b = entries(to)
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    if (keys.size) {
      for (const k of keys)
        compare(
          (field ? field + ' · ' : '') + (k === 'nodes' ? '节点' : k === 'edges' ? '连线' : k),
          a[k],
          b[k],
          changes,
        )
      return
    }
  }
  if (JSON.stringify(from) !== JSON.stringify(to)) changes.push({ field, from, to })
}
export function WorkflowDiff({ before, after }: { before?: WorkflowDefinition; after: WorkflowDefinition }) {
  const changes: Change[] = []
  compare('', before && redactDefinition(before), redactDefinition(after), changes)
  return (
    <details className="studio-diff" open={changes.length <= 10}>
      <summary data-tip="展开或收起字段对比">
        {changes.length ? '查看 ' + changes.length + ' 项字段变更' : '两个版本的可见字段相同'}
      </summary>
      <div>
        {changes.map(({ field, from, to }) => (
          <div key={field}>
            <strong>{field}</strong>
            {from !== undefined && <code className="diff-old">− {JSON.stringify(from)}</code>}
            {to !== undefined && <code className="diff-new">+ {JSON.stringify(to)}</code>}
          </div>
        ))}
      </div>
    </details>
  )
}
