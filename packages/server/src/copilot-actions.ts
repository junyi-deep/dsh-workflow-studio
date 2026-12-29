import { z } from 'zod'
import {
  workflowDefinitionSchema,
  workflowEdgeSchema,
  workflowNodeSchema,
  type WorkflowDefinition,
} from '@dsh-workflow/shared'
import { normalizeNodeType } from '@dsh-workflow/core'
import { invalidAdapterResponse } from './validation.js'

const nodeId = workflowNodeSchema.shape.id
const fields = workflowDefinitionSchema.shape
const settings = fields.settings.unwrap().shape
const metadata = z
  .strictObject({
    name: fields.name.optional(),
    description: fields.description.unwrap().optional(),
    tags: fields.tags.unwrap().optional(),
    category: fields.category.unwrap().optional(),
    favorite: fields.favorite.unwrap().optional(),
  })
  .refine((value) => Object.keys(value).length > 0)
const tuning = z
  .strictObject({
    maxConcurrency: settings.maxConcurrency.unwrap().optional(),
    maxExecutionMs: settings.maxExecutionMs.unwrap().optional(),
    maxLoopIterations: settings.maxLoopIterations.unwrap().optional(),
  })
  .refine((value) => Object.keys(value).length > 0)
const node = workflowNodeSchema.strict()
const edge = workflowEdgeSchema.strict()
const definition = workflowDefinitionSchema
  .strict()
  .extend({ nodes: node.array().max(1000), edges: edge.array().max(3000) })
const action = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('create_workflow'), definition }),
  z.strictObject({ tool: z.literal('generate_subworkflow'), definition }),
  z.strictObject({ tool: z.literal('update_workflow'), changes: metadata }),
  z.strictObject({ tool: z.literal('add_node'), node }),
  z.strictObject({ tool: z.literal('delete_node'), nodeId }),
  z.strictObject({ tool: z.literal('connect_nodes'), edge }),
  z.strictObject({ tool: z.literal('disconnect_nodes'), edgeId: workflowEdgeSchema.shape.id }),
  z.strictObject({
    tool: z.literal('configure_node'),
    nodeId,
    config: z.record(z.string().min(1), z.json()).refine((value) => Object.keys(value).length > 0),
  }),
  z.strictObject({ tool: z.literal('optimize_workflow'), settings: tuning }),
  z.strictObject({ tool: z.literal('validate_workflow') }),
  z.strictObject({ tool: z.literal('explain_workflow'), explanation: z.string().trim().min(1).max(8000) }),
])
const envelope = z.strictObject({
  actions: z.array(action).min(1).max(100),
  summary: z.string().max(8000).optional(),
})

function reject(message: string, index?: number): never {
  throw invalidAdapterResponse('DSH Copilot', { message, index })
}

// Only the data in a cloned candidate is changed. API targets, permissions,
// confirmation tokens and execution requests never come from the model.
export function compileActions(
  output: unknown,
  original: WorkflowDefinition | undefined,
  mode: 'generate' | 'modify',
) {
  const result = envelope.safeParse(output)
  if (!result.success)
    throw invalidAdapterResponse(
      'DSH Copilot',
      result.error.issues.map(({ path, message }) => ({ path: path.join('.'), message })),
    )
  const { actions, summary } = result.data
  let candidate = original && structuredClone(original)
  let readPhase = false
  let changed = false
  const reports: string[] = []
  for (const [index, item] of actions.entries()) {
    const inspect = item.tool === 'validate_workflow' || item.tool === 'explain_workflow'
    if (readPhase && !inspect) reject('校验和解释必须位于所有修改操作之后。', index)
    if (!inspect) changed = true
    readPhase = inspect
    if (item.tool === 'create_workflow' || item.tool === 'generate_subworkflow') {
      if (index !== 0 || mode !== 'generate') reject('新建工作流只能作为生成请求的第一项操作。', index)
      candidate = item.definition
      continue
    }
    if (!candidate) reject('操作缺少基础工作流。', index)
    switch (item.tool) {
      case 'update_workflow':
        Object.assign(candidate, item.changes)
        break
      case 'add_node':
        if (candidate.nodes.some((n) => n.id === item.node.id)) reject('节点 ID 已存在。', index)
        candidate.nodes.push(item.node)
        break
      case 'delete_node': {
        const target = candidate.nodes.find((n) => n.id === item.nodeId)
        if (!target) reject('删除的节点不存在。', index)
        const type = normalizeNodeType(target.type)
        if (
          (type === 'end' && candidate.nodes.filter((n) => normalizeNodeType(n.type) === 'end').length === 1) ||
          (type.endsWith('-trigger') &&
            candidate.nodes.filter((n) => normalizeNodeType(n.type).endsWith('-trigger')).length === 1)
        )
          reject('请保留工作流的开始和结束节点。', index)
        candidate.nodes = candidate.nodes.filter((n) => n.id !== item.nodeId)
        candidate.edges = candidate.edges.filter((e) => e.source !== item.nodeId && e.target !== item.nodeId)
        break
      }
      case 'configure_node': {
        const target = candidate.nodes.find((n) => n.id === item.nodeId)
        if (!target) reject('配置的节点不存在。', index)
        if (['constructor', 'prototype', '__proto__'].some((key) => Object.hasOwn(item.config, key)))
          reject('配置键无效。', index)
        target.config = { ...target.config, ...item.config }
        break
      }
      case 'disconnect_nodes': {
        const position = candidate.edges.findIndex((e) => e.id === item.edgeId)
        if (position === -1) reject('要断开的连线不存在。', index)
        candidate.edges.splice(position, 1)
        break
      }
      case 'connect_nodes': {
        const { id, source, target } = item.edge
        if (candidate.edges.some((e) => e.id === id)) reject('连线 ID 已存在。', index)
        if (!candidate.nodes.some((n) => n.id === source) || !candidate.nodes.some((n) => n.id === target))
          reject('连线端点不存在。', index)
        candidate.edges.push(item.edge)
        break
      }
      case 'optimize_workflow':
        Object.assign(candidate.settings, item.settings)
        break
      case 'validate_workflow':
        reports.push('候选工作流已通过服务端校验。')
        break
      case 'explain_workflow':
        reports.push(item.explanation)
        break
    }
  }
  if (!candidate) reject('未生成工作流。')
  const tools = actions.map((a) => a.tool)
  const creation = tools[0] === 'create_workflow' || tools[0] === 'generate_subworkflow'
  if (tools[0] === 'generate_subworkflow') {
    const entries = candidate.nodes
      .map((n) => normalizeNodeType(n.type))
      .filter((type) => type.endsWith('-trigger'))
    if (entries.length !== 1 || entries[0] !== 'manual-trigger') reject('独立子流程需要唯一的手动入口。')
  }
  return {
    definition: candidate,
    summary: [summary, ...reports].filter(Boolean).join('\n'),
    tools,
    readOnly: !changed,
    creation,
  }
}
