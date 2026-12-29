import { workflowDefinitionSchema } from '@dsh-workflow/shared'
import { describe, expect, it, vi } from 'vitest'
import { createStandaloneServices } from '../src/index.js'
import { csrf, withApp } from './helpers.js'

function example(
  type = 'map',
  config: object = { expression: 'item.title' },
  exampleInput: unknown = [{ title: '拣货' }, { title: '发运' }],
) {
  const nodes = [
    { id: 'start', type: 'manual-trigger', config: {} },
    { id: 'operation', type, config },
    { id: 'end', type: 'end', config: {} },
  ].map((node, i) => ({ ...node, name: node.id, position: { x: 260 * i, y: 0 } }))
  return workflowDefinitionSchema.parse({
    name: '订单标题',
    nodes,
    edges: [
      { id: 'first', source: 'start', target: 'operation' },
      { id: 'last', source: 'operation', target: 'end' },
    ],
    settings: {
      maxExecutionMs: 45000,
      maxLoopIterations: 200,
      maxConcurrency: 2,
      timezone: 'UTC',
      workspaceId: 'orders',
      sessionId: 'previous',
    },
    exampleInput,
  })
}

function studio(definition = example()) {
  const host = {
    available: () => true,
    has: () => true,
    list: async () => [],
    create: vi.fn(async () => 'unexpected'),
    rename: vi.fn(async () => {}),
    activate: vi.fn(async () => {}),
  }
  const { services, storage } = createStandaloneServices({
    database: ':memory:',
    recover: false,
    dsh: {
      listModels: () => [],
      listSkills: () => [],
      listAgents: () => [],
      workspaces: host,
      copilot: {
        generate: () => ({ definition }),
        modify: () => ({ actions: [{ tool: 'update_workflow', changes: { name: '订单汇总' } }] }),
      },
    },
  })
  services.workspaces!.setDefault('default')
  // SQLite counts every write on this connection, even ones a test run later undoes.
  const writes = () => storage.db.prepare('SELECT total_changes() AS writes').get()?.writes
  return { services, writes, host }
}

type Post = (path: string, payload: object, status?: number) => Promise<any>
async function scenario(
  definition: ReturnType<typeof example>,
  check: (ctx: ReturnType<typeof studio> & { post: Post }) => Promise<void>,
) {
  const ctx = studio(definition)
  await withApp(ctx.services, async (app) => {
    const post: Post = async (path, payload, status = 200) => {
      const response = await app.inject({ method: 'POST', url: '/api/copilot/' + path, headers: csrf, payload })
      expect(response.statusCode, response.body).toBe(status)
      return status === 204 ? undefined : response.json()
    }
    await check({ ...ctx, post })
    expect(ctx.host.create).not.toHaveBeenCalled()
    expect(ctx.host.activate).not.toHaveBeenCalled()
    expect(ctx.host.rename).not.toHaveBeenCalled()
  })
}

describe('Copilot proposal trial runs', () => {
  it('uses the proposed graph and example input without persisting a run or changing settings', async () => {
    const original = example()
    await scenario(original, async ({ services, post, writes }) => {
      const saved = await services.workflows.create(original)
      const before = await services.workflows.get(saved.id)
      const proposal = await post('modify', {
        prompt: '改名',
        workflow: before.definition,
        workflowId: saved.id,
        expectedVersion: saved.version,
      })
      const payload = { confirmToken: proposal.confirmToken }
      const count = writes()
      const result = await post('test', payload)
      expect(result.status).toBe('success')
      expect(JSON.parse(result.output)).toEqual(['拣货', '发运'])
      expect(await post('test', payload)).toEqual(result)
      expect(writes()).toBe(count)
      expect(await services.workflows.get(saved.id)).toEqual(before)
      expect((await services.runs.list({ page: 1, pageSize: 10 })).total).toBe(0)
      // Testing is repeatable, but only a separate confirmation may write to the live workflow.
      const applied = await post('apply', payload)
      expect(applied.definition.settings).toEqual(original.settings)
      expect(applied.workflow).toMatchObject({
        id: saved.id,
        version: 2,
        enabled: false,
        definition: { name: '订单汇总' },
      })
      expect((await post('test', payload, 409)).error.code).toBe('CONFIRMATION_EXPIRED')
    })
  })

  it('reports the actual failing node without saving the broken draft', async () => {
    await scenario(
      example('map', { expression: 'item.title' }, { title: 'not an array' }),
      async ({ post, writes }) => {
        const count = writes()
        const { confirmToken } = await post('generate', { prompt: '映射示例' })
        const result = await post('test', { confirmToken })
        expect(result).toMatchObject({ status: 'failed', message: expect.stringContaining('operation') })
        expect(result).not.toHaveProperty('output')
        expect(writes()).toBe(count)
        await post('cancel', { confirmToken }, 204)
      },
    )
  })

  it('redacts the automatic test output and leaves the example intact for the user', async () => {
    const data = [{ token: 'private-token', note: 'Bearer private-secret', title: '拣货' }]
    await scenario(example('map', { expression: 'item' }, data), async ({ post, writes }) => {
      const { confirmToken } = await post('generate', { prompt: '安全试跑' })
      const count = writes()
      const result = await post('test', { confirmToken })
      expect(result.status).toBe('success')
      expect(result.output).toContain('拣货')
      expect(result.output).not.toContain('private-')
      const draft = await post('apply', { confirmToken, draftOnly: true })
      expect(draft.definition.exampleInput).toEqual(data)
      expect(writes()).toBe(count)
    })
  })

  it.each([
    ['http', { method: 'POST', url: 'https://example.invalid/orders' }],
    ['delay', { ms: 2001 }],
  ] as const)('skips %s even when the caller supplies a replacement definition', async (type, config) => {
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network in tests'))
    try {
      await scenario(example(type, config), async ({ post, writes }) => {
        const count = writes()
        const { confirmToken } = await post('generate', { prompt: '试跑' })
        const result = await post('test', { confirmToken, definition: example() })
        expect(result).toMatchObject({ status: 'skipped', message: expect.stringContaining('operation') })
        expect(writes()).toBe(count)
        expect(network).not.toHaveBeenCalled()
      })
    } finally {
      network.mockRestore()
    }
  })

  it('rejects a missing, unknown, cancelled or expired confirmation token', async () => {
    await scenario(example(), async ({ post, writes }) => {
      const count = writes()
      await post('test', {}, 400)
      const rejected = async (confirmToken: string) => {
        const result = await post('test', { confirmToken }, 409)
        expect(result.error.code).toBe('CONFIRMATION_EXPIRED')
        expect(result).not.toHaveProperty('output')
      }
      await rejected('x'.repeat(43))
      const { confirmToken } = await post('generate', { prompt: '放弃' })
      await post('cancel', { confirmToken }, 204)
      await rejected(confirmToken)
      const fresh = await post('generate', { prompt: '过期' })
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(fresh.expiresAt))
      try {
        await rejected(fresh.confirmToken)
      } finally {
        now.mockRestore()
      }
      expect(writes()).toBe(count)
    })
  })
})
