import { describe, expect, it } from 'vitest'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'
import { compileActions } from '../src/copilot-actions.js'
import { createStandaloneServices } from '../src/index.js'
import { csrf, withApp } from './helpers.js'

const node = (id: string, type: string, config: Record<string, unknown> = {}) => ({
  id,
  type,
  name: id,
  position: { x: 0, y: 0 },
  config,
})
const entry = node('entry', 'manual-trigger')
const first = workflowDefinitionSchema.parse({
  name: 'Original',
  nodes: [entry, node('a', 'delay', { ms: 2 })],
  edges: [{ id: 'e', source: 'entry', target: 'a' }],
})
const extra = node('b', 'end')
const edge = { id: 'b-edge', source: 'a', target: 'b' }
const add = { tool: 'add_node', node: extra }
const connect = { tool: 'connect_nodes', edge }

async function scenario(
  actions: object[],
  test: (
    preview: any,
    confirm: () => Promise<any>,
    services: ReturnType<typeof createStandaloneServices>['services'],
  ) => Promise<void>,
  mode = 'modify',
  expected = 200,
) {
  const generate = () => ({ actions })
  const { services } = createStandaloneServices({
    recover: false,
    dsh: {
      listAgents: () => [],
      listModels: () => [],
      listSkills: () => [],
      copilot: { generate, modify: generate },
    },
  })
  await withApp(services, async (app) => {
    const original = await services.workflows.create(first)
    const payload = {
      prompt: 'test',
      workflow: first,
      ...(mode === 'modify' ? { workflowId: original.id, expectedVersion: 1 } : {}),
    }
    const proposal = await app.inject({ method: 'POST', url: '/api/copilot/' + mode, headers: csrf, payload })
    expect(proposal.statusCode, proposal.body).toBe(expected)
    expect((await services.stats()).workflows).toBe(1)
    expect((await services.workflows.get(original.id)).definition).toEqual(first)
    const preview = proposal.json()
    const confirm = async () => {
      const applied = await app.inject({
        method: 'POST',
        url: '/api/copilot/apply',
        headers: csrf,
        payload: { confirmToken: preview.confirmToken },
      })
      expect(applied.statusCode, applied.body).toBe(200)
      return applied.json().workflow
    }
    await test(preview, confirm, services)
  })
}

describe('structured Copilot actions with real preflight and persistence', () => {
  it('disconnects a precise edge before inserting a step, leaving the input workflow untouched', () => {
    const actions = [
      { tool: 'disconnect_nodes', edgeId: 'e' },
      { tool: 'add_node', node: node('wait', 'delay', { ms: 20 }) },
      { tool: 'connect_nodes', edge: { id: 'new', source: 'entry', target: 'wait' } },
      { tool: 'connect_nodes', edge: { id: 'next', source: 'wait', target: 'a' } },
    ]
    const { definition } = compileActions({ actions }, first, 'modify')
    expect(definition.edges.map(({ source, target }) => [source, target])).toEqual([
      ['entry', 'wait'],
      ['wait', 'a'],
    ])
    expect(() => compileActions({ actions: [actions[0]] }, definition, 'modify')).toThrow()
    expect(first.edges).toEqual([{ id: 'e', source: 'entry', target: 'a' }])
  })

  it('create_workflow creates one unarmed workflow after confirmation', () =>
    scenario(
      [{ tool: 'create_workflow', definition: { ...first, name: 'Created' } }],
      async (preview, confirm, services) => {
        expect(preview.tools).toEqual(['create_workflow'])
        expect(await confirm()).toMatchObject({ enabled: false, definition: { name: 'Created' } })
        expect((await services.stats()).workflows).toBe(2)
      },
      'generate',
    ))
  it('update_workflow preserves unrelated metadata and targets version 1', () =>
    scenario([{ tool: 'update_workflow', changes: { name: 'Renamed' } }], async (preview, confirm) => {
      expect(await confirm()).toMatchObject({
        id: preview.workflowId,
        version: 2,
        definition: { ...first, name: 'Renamed' },
      })
    }))
  it('add_node appends a typed node and preserves existing graph', () =>
    scenario([add, connect], async (preview, confirm) => {
      expect(preview.definition.nodes[2]).toMatchObject(extra)
      expect((await confirm()).definition.nodes).toHaveLength(3)
    }))
  it('delete_node removes all incident edges', () =>
    scenario([{ tool: 'delete_node', nodeId: 'a' }], async (_, confirm) => {
      expect((await confirm()).definition).toMatchObject({ nodes: [entry], edges: [] })
    }))
  it('connect_nodes preserves explicit handles and conditions', () =>
    scenario(
      [add, { tool: 'connect_nodes', edge: { ...edge, sourceHandle: 'default', condition: 'true' } }],
      async (_, confirm) => {
        expect((await confirm()).definition.edges[1]).toMatchObject({
          ...edge,
          sourceHandle: 'default',
          condition: 'true',
        })
      },
    ))
  it('configure_node updates only the selected configuration', () =>
    scenario([{ tool: 'configure_node', nodeId: 'a', config: { ms: 7 } }], async (_, confirm) => {
      expect((await confirm()).definition.nodes[1].config).toEqual({ ms: 7 })
    }))
  it('validate_workflow is read-only and preflights the final graph', () =>
    scenario([{ tool: 'validate_workflow' }], async (preview) => {
      expect(preview.readOnly).toBe(true)
      expect(preview.confirmToken).toBeUndefined()
      expect(preview.plan).toHaveLength(2)
    }))
  it('explain_workflow returns the explanation without issuing a write token', () =>
    scenario([{ tool: 'explain_workflow', explanation: 'A short delay.' }], async (preview) => {
      expect(preview.summary).toBe('A short delay.')
      expect(preview.confirmToken).toBeUndefined()
    }))
  it('optimize_workflow changes bounded execution limits without replacing nodes', () =>
    scenario([{ tool: 'optimize_workflow', settings: { maxConcurrency: 2 } }], async (_, confirm) => {
      const saved = await confirm()
      expect(saved.definition.settings).toEqual({ ...first.settings, maxConcurrency: 2 })
      expect(saved.definition.nodes).toEqual(first.nodes)
    }))
  it('generate_subworkflow always creates a separate draft and leaves the source intact', () =>
    scenario(
      [{ tool: 'generate_subworkflow', definition: { ...first, name: 'Child' } }],
      async (preview, confirm, services) => {
        expect(preview.workflowId).toBeUndefined()
        expect(await confirm()).toMatchObject({ enabled: false, definition: { name: 'Child' } })
        const list = await services.workflows.list({ sort: 'name', order: 'asc', page: 1, pageSize: 10 })
        expect(list.items.map((w) => [w.definition.name, w.version])).toEqual([
          ['Child', 1],
          ['Original', 1],
        ])
      },
      'generate',
    ))
  it.each([
    [{ tool: 'unknown' }],
    [{ tool: 'generate_subworkflow', definition: first }],
    [{ tool: 'delete_node', nodeId: 'missing' }],
    [{ tool: 'configure_node', nodeId: 'a', config: { ms: -1 } }],
    [{ tool: 'update_workflow', changes: { enabled: true } }],
    [add],
    [connect],
    [{ tool: 'validate_workflow' }, add, connect],
  ])('rejects forbidden or invalid actions before issuing a token %#', (...actions) =>
    scenario(
      actions,
      async (preview) => {
        expect(preview.error.code).toBe('INVALID_ADAPTER_RESPONSE')
        expect(preview.confirmToken).toBeUndefined()
      },
      'modify',
      502,
    ),
  )
})
