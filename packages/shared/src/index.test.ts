import { describe, expect, it } from 'vitest'
import { batchRunInputSchema, workflowDefinitionSchema } from './index.js'

const definition = {
  schemaVersion: '1.0',
  name: 'Smoke workflow',
  description: '',
  tags: [],
  category: 'general',
  favorite: false,
  nodes: [
    {
      id: 'trigger', type: 'trigger.manual', name: 'Manual', position: { x: 0, y: 0 }, config: {},
      timeoutMs: 30_000, retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' }, onError: 'fail', risk: 'low',
    },
  ],
  edges: [],
  settings: { maxConcurrency: 4, maxExecutionMs: 3_600_000, maxLoopIterations: 1000, maxSubworkflowDepth: 5, timezone: 'Asia/Shanghai' },
}

describe('workflowDefinitionSchema', () => {
  it('accepts a valid definition and applies defaults', () => {
    const result = workflowDefinitionSchema.parse(definition)
    expect(result.nodes[0]?.retry.maxAttempts).toBe(1)
    expect(result.settings.maxConcurrency).toBe(4)
  })

  it('rejects invalid node identifiers and unsafe limits', () => {
    expect(() => workflowDefinitionSchema.parse({
      ...definition,
      nodes: [{ ...definition.nodes[0], id: 'bad id with spaces' }],
    })).toThrow()
    expect(() => workflowDefinitionSchema.parse({
      ...definition,
      settings: { ...definition.settings, maxConcurrency: 0 },
    })).toThrow()
  })
})

describe('batchRunInputSchema', () => {
  it('bounds batch size and concurrency', () => {
    const item = { workflowId: crypto.randomUUID(), input: { value: 1 } }
    expect(batchRunInputSchema.parse({ items: [item], concurrency: 4, priority: 0 }).items).toHaveLength(1)
    expect(() => batchRunInputSchema.parse({ items: [item], concurrency: 100, priority: 0 })).toThrow()
  })
})
