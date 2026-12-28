import { describe, expect, it, vi } from 'vitest'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'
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

describe('local review of pasted DSH conversation actions', () => {
  const url = '/api/copilot/review'
  const create = { actions: [{ tool: 'create_workflow', definition: first }], summary: '新建工作流' }
  const rename = { actions: [{ tool: 'update_workflow', changes: { name: 'Revised' } }] }

  it('preflights locally without a model, issues a single-use token and supports draft-only confirmation', async () => {
    const { services } = createStandaloneServices({ recover: false })
    await withApp(services, async (app) => {
      const response = await app.inject({ method: 'POST', url, headers: csrf, payload: { output: create } })
      expect(response.statusCode, response.body).toBe(200)
      const preview = response.json()
      expect(preview).toMatchObject({ tools: ['create_workflow'], readOnly: false, summary: create.summary })
      expect(preview.plan).toHaveLength(3)
      expect(preview.definition.nodes.at(-1)).toMatchObject({ type: 'end' })
      expect(preview.definition.nodes.slice(0, -1)).toEqual(first.nodes)
      expect(preview.diff.length).toBeGreaterThan(0)
      expect(preview.confirmToken).toHaveLength(43)
      expect(await services.stats()).toMatchObject({ workflows: 0, todayRuns: 0 })
      const apply = (draftOnly: boolean) =>
        app.inject({
          method: 'POST',
          url: '/api/copilot/apply',
          headers: csrf,
          payload: { confirmToken: preview.confirmToken, draftOnly },
        })
      const draft = await apply(true)
      expect(draft.statusCode).toBe(200)
      expect(draft.json()).toEqual({ definition: preview.definition, diff: preview.diff })
      const replay = await apply(false)
      expect(replay.statusCode).toBe(409)
      expect(replay.json().error.code).toBe('CONFIRMATION_EXPIRED')
      expect(await services.stats()).toMatchObject({ workflows: 0, todayRuns: 0 })
    })
  })

  it('checks saved versions both before review and when confirming a write', async () => {
    const { services } = createStandaloneServices({ recover: false })
    await withApp(services, async (app) => {
      const { id: workflowId } = await services.workflows.create(first)
      const payload = { output: rename, workflow: first, workflowId, expectedVersion: 1 }
      const review = () => app.inject({ method: 'POST', url, headers: csrf, payload })
      const preview = (await review()).json()
      expect(preview).toMatchObject({ workflowId, expectedVersion: 1, definition: { name: 'Revised' } })
      expect(preview.diff).toEqual([{ op: 'replace', path: '/name', value: 'Revised' }])
      expect((await services.workflows.get(workflowId)).definition).toEqual(first)
      await services.workflows.update(workflowId, { ...first, name: 'Newer' }, 1)
      const outdated = await review()
      expect(outdated.statusCode).toBe(409)
      expect(outdated.json().error.code).toBe('VERSION_CONFLICT')
      const stale = await app.inject({
        method: 'POST',
        url: '/api/copilot/apply',
        headers: csrf,
        payload: { confirmToken: preview.confirmToken },
      })
      expect(stale.statusCode).toBe(409)
      expect(stale.json().error.code).toBe('VERSION_CONFLICT')
      expect((await services.workflows.get(workflowId)).definition.name).toBe('Newer')
    })
  })

  it('keeps unsaved edits local, and never issues a token for read-only checks', async () => {
    const adapter = vi.fn(() => create)
    const { services } = createStandaloneServices({
      recover: false,
      dsh: {
        listAgents: () => [],
        listModels: () => [],
        listSkills: () => [],
        copilot: { generate: adapter, modify: adapter },
      },
    })
    const discover = vi.spyOn(services, 'nodes')
    await withApp(services, async (app) => {
      const review = (output: object) =>
        app.inject({ method: 'POST', url, headers: csrf, payload: { workflow: first, output } })
      const edited = (await review(rename)).json()
      expect(edited.definition.name).toBe('Revised')
      expect(edited.workflowId).toBeUndefined()
      const checked = (await review({ actions: [{ tool: 'validate_workflow' }] })).json()
      expect(checked).toMatchObject({ readOnly: true, definition: first, diff: [] })
      expect(checked.confirmToken).toBeUndefined()
      expect(adapter).not.toHaveBeenCalled()
      expect(discover).not.toHaveBeenCalled()
      expect(await services.stats()).toMatchObject({ workflows: 0, todayRuns: 0 })
    })
  })

  it('rejects malformed envelopes, forbidden operations and preflight failures without side effects', async () => {
    const { services } = createStandaloneServices({ recover: false })
    await withApp(services, async (app) => {
      const workflowId = '11111111-1111-4111-8111-111111111111'
      for (const payload of [
        {},
        { output: create, prompt: 'do not call a model' },
        { output: create, workflowId, expectedVersion: 1 },
        { workflow: first, output: rename, workflowId },
        { workflow: first, output: rename, expectedVersion: 1 },
        { output: { definition: first } },
        { output: { patch: [{ op: 'replace', path: '/name', value: 'Unexpected' }] } },
        { output: { ...create, confirmToken: 'injected' } },
        { output: { actions: [] } },
        { output: rename },
        { workflow: first, output: create },
        { workflow: first, output: { actions: [{ tool: 'run_workflow' }] } },
        {
          workflow: first,
          output: { actions: [{ tool: 'configure_node', nodeId: 'a', config: { prototype: 1 } }] },
        },
        { workflow: first, output: { actions: [{ tool: 'update_workflow', changes: { enabled: true } }] } },
        { workflow: first, output: { actions: [{ tool: 'configure_node', nodeId: 'a', config: { ms: -1 } }] } },
        { workflow: first, output: { actions: [add] } },
      ]) {
        const response = await app.inject({ method: 'POST', url, headers: csrf, payload })
        expect(response.statusCode, response.body).toBe(400)
        expect(response.json().error.code).toBe('VALIDATION_ERROR')
        expect(response.json().confirmToken).toBeUndefined()
      }
      expect(await services.stats()).toMatchObject({ workflows: 0, todayRuns: 0 })
    })
  })
})
