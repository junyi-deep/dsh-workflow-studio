import {
  workflowDefinitionSchema,
  type NodeDefinition,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@dsh-workflow/shared'
import type { NodeContext, NodeExecutionResult, NodeExecutor } from '../src/index.js'

export function node(
  id: string,
  type: string,
  config: Record<string, unknown> = {},
  overrides: Partial<WorkflowNode> = {},
): WorkflowNode {
  return {
    id,
    type,
    name: id,
    position: { x: 0, y: 0 },
    config,
    timeoutMs: 1000,
    retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' },
    onError: 'fail',
    risk: 'low',
    ...overrides,
  }
}

export function workflow(
  nodes: WorkflowNode[],
  edges: WorkflowDefinition['edges'],
  settings: Partial<WorkflowDefinition['settings']> = {},
): WorkflowDefinition {
  return workflowDefinitionSchema.parse({ name: 'test', nodes, edges, settings })
}

export function edge(
  id: string,
  source: string,
  target: string,
  sourceHandle?: string,
  targetHandle?: string,
): WorkflowDefinition['edges'][number] {
  return { id, source, target, sourceHandle, targetHandle }
}

export function customExecutor(
  type: string,
  execute: (context: NodeContext) => Promise<NodeExecutionResult> | NodeExecutionResult,
): NodeExecutor {
  const definition: NodeDefinition = {
    type,
    name: type,
    description: 'test executor',
    category: 'test',
    version: '1',
    inputs: [
      { name: 'default', type: 'any', required: false },
      { name: 'next', type: 'any', required: false },
    ],
    outputs: [{ name: 'default', type: 'any' }],
    configSchema: {},
    defaultConfig: {},
    risk: 'low',
    available: true,
  }
  return { definition, execute: async (context) => execute(context) }
}

export const until = async (predicate: () => boolean, timeoutMs = 2000) => {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
