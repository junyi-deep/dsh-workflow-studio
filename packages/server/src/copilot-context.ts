import { redactSensitive } from '@dsh-workflow/core'
import type { NodeDefinition, WorkflowDefinition, WorkflowRecord } from '@dsh-workflow/shared'
import type { CopilotContext, StudioServices } from './types.js'
import type { Mention } from './schemas.js'
import { cleanText, isSensitiveQueryKey } from './skill-data.js'
import { StudioError } from './errors.js'

// Sanitize the model's copy only. Structured edits are merged into the original
// so masked values never replace credentials when an unrelated node changes.
export function forModel<T>(input: T): T {
  function mask(value: unknown, field = ''): unknown {
    if (typeof value === 'string') return cleanText(value, field === 'code')
    if (Array.isArray(value)) return value.map((item) => mask(item, field))
    if (!value || typeof value !== 'object') return value
    const entry = value as Record<string, unknown>
    const hide = entry.sensitive || entry.isSensitive || entry.redacted || entry.inputType === 'password'
    return Object.fromEntries(
      Object.entries(entry).map(([key, item]) => [
        key,
        /^(?:workspaceId|sessionId|parentId|credentialId|cdpEndpoint|cdpUrl|密码|密钥|令牌|验证码|口令)$/i.test(key) ||
        (field === 'query' && isSensitiveQueryKey(key)) ||
        (hide && /^(value|input|text)$/i.test(key))
          ? '[REDACTED]'
          : mask(item, key),
      ]),
    )
  }
  return mask(redactSensitive(input)) as T
}

export async function modelContext<
  T extends { prompt?: string; workflow?: WorkflowDefinition; references?: Mention[]; analysisOnly?: boolean },
>(services: StudioServices, input: T, catalog: NodeDefinition[]): Promise<Omit<T, 'references'> & CopilotContext> {
  const { references, ...request } = input
  if (!references?.length) return forModel(request)
  const records = new Map<string, WorkflowRecord>()
  const resolved: Record<string, unknown>[] = []
  let remaining = 96000
  const append = (item: Record<string, unknown>) => {
    remaining -= JSON.stringify(item).length
    if (remaining < 0)
      throw new StudioError(400, 'CONTEXT_TOO_LARGE', '引用内容过长，请选择具体节点或减少引用的工作流。')
    resolved.push(item)
  }
  for (const ref of references) {
    if (ref.kind === 'type') {
      const spec = catalog.find((n) => n.type === ref.nodeType)
      if (!spec) throw new StudioError(400, 'UNKNOWN_NODE_TYPE', '引用的节点类型已不可用，请重新选择。')
      const { type, name, description, category, inputs, outputs, risk, available, configSchema } = spec
      append({ kind: 'type', type, name, description, category, inputs, outputs, risk, available, configSchema })
      continue
    }
    let graph = input.workflow
    let source: Record<string, unknown> = { source: 'current' }
    if ('workflowId' in ref) {
      const saved = records.get(ref.workflowId) ?? (await services.workflows.get(ref.workflowId))
      if (saved.version !== ref.version)
        throw new StudioError(409, 'VERSION_CONFLICT', '引用的工作流版本已更新，请移除旧引用并重新选择。')
      records.set(saved.id, saved)
      graph = saved.definition
      source = { source: 'library', workflowId: saved.id, version: saved.version }
    }
    if (!graph) throw new StudioError(400, 'MISSING_WORKFLOW', '没有可供引用的当前工作流。')
    const { name, nodes, edges } = graph
    if (ref.kind === 'workflow') {
      // The current document is already supplied once as workflow.
      append({ kind: ref.kind, ...source, name, ...('workflowId' in ref ? { definition: graph } : {}) })
      continue
    }
    const node = nodes.find((n) => n.id === ref.nodeId)
    if (!node) throw new StudioError(400, 'MISSING_NODE', '引用的节点已不存在，请重新选择。')
    const adjacent = edges.filter((e) => e.target === node.id || e.source === node.id)
    const ids = new Set(adjacent.flatMap((e) => [e.source, e.target]))
    const neighbors = nodes
      .filter((n) => n.id !== node.id && ids.has(n.id))
      .map(({ id, type, name }) => ({ id, type, name }))
    const spec = catalog.find((n) => n.type === node.type)
    append({
      kind: ref.kind,
      ...source,
      workflowName: name,
      node,
      neighbors,
      edges: adjacent,
      inputs: spec?.inputs,
      outputs: spec?.outputs,
      configSchema: spec?.configSchema,
    })
  }
  return forModel({ ...request, references: resolved })
}
