import { workflowDefinitionSchema } from '@dsh-workflow/shared'
import { describe, expect, it, vi } from 'vitest'
import { createStandaloneServices } from '../src/index.js'
import type { CopilotExplainInput, CopilotGenerateInput } from '../src/types.js'
import { csrf, withApp, workflowId } from './helpers.js'

function graph(name: string, ms: number) {
  const node = (id: string, type: string, config: object = {}) => ({
    id,
    name: name + ' ' + id,
    type,
    config,
    position: { x: 0, y: 0 },
  })
  return workflowDefinitionSchema.parse({
    name,
    nodes: [
      node('start', 'manual-trigger'),
      node('wait', 'delay', { ms }),
      node('next', 'delay', { ms: 37 }),
      node('end', 'end'),
    ],
    edges: [
      { id: 'first', source: 'start', target: 'wait' },
      { id: 'second', source: 'wait', target: 'next' },
      { id: 'last', source: 'next', target: 'end' },
    ],
    exampleInput: {
      order: name,
      note: 'Basic private-header password="private-value" ?auth=private-grant&sig=private-signature',
      query: { key: 'private-query', signature: 'private-parameter' },
      password: 'private-password',
      credentialId: 'private-credential',
      cdpEndpoint: 'ws://private-debugger',
      密钥: 'private-key',
      url: 'https://user:private-pwd@example.test/path?signature=private-sig&order=42',
      fields: [
        { sensitive: true, value: 'private-value' },
        { inputType: 'password', text: 'private-text' },
      ],
    },
  })
}

const current = graph('草稿', 5)
const reference = graph('订单', 80)
const prompt = '比较 @订单 和当前节点'
const selected = { kind: 'node', nodeId: 'wait' }
const catalogItem = { kind: 'type', nodeType: 'delay' }
const edit = { actions: [{ tool: 'configure_node', nodeId: 'wait', config: { ms: 22 } }] }

it('prepares masked DSH quotes and validates draft proposals without calling a direct model', async () => {
  const { services, model } = fixture()
  await withApp(services, async (app) => {
    const post = (path: string, payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/api/' + path, headers: csrf, payload })
    const workflow = structuredClone(current)
    workflow.settings.sessionId = 'private-session'
    workflow.settings.workspaceId = 'private-workspace'
    const requestId = crypto.randomUUID()
    const quote = await post('designer/context', { workflow, references: [selected], generate: false, requestId })
    expect(quote.json().text).toContain(requestId)
    expect(quote.json().text).toContain('neighbors')
    expect(quote.json().text).not.toContain('private-')
    const preview = await post('designer/preview', { workflow, generate: false, proposal: edit })
    expect(preview.statusCode, preview.body).toBe(200)
    const applied = await post('copilot/apply', { confirmToken: preview.json().confirmToken, draftOnly: true })
    expect(applied.json().definition.settings.sessionId).toBe('private-session')
    expect(applied.json().definition.nodes[1].config.ms).toBe(22)
    const invalid = await post('designer/preview', {
      workflow,
      generate: false,
      proposal: { actions: [{ tool: 'run_workflow' }] },
    })
    expect(invalid.statusCode).toBeGreaterThanOrEqual(400)
    expect(model).not.toHaveBeenCalled()
  })
})

function fixture() {
  const model = vi.fn<(request: CopilotGenerateInput | CopilotExplainInput) => unknown>(() => ({
    answer: '比较完成',
  }))
  const { services } = createStandaloneServices({
    database: ':memory:',
    recover: false,
    dsh: {
      listAgents: () => [],
      listModels: () => [],
      listSkills: () => [],
      copilot: { generate: model, modify: model, explain: model },
    },
  })
  return { services, model }
}

async function scenario(
  test: (
    ctx: ReturnType<typeof fixture> & {
      post: (method: string, payload: object, status?: number) => Promise<any>
      library: { workflowId: string; version: number }
    },
  ) => Promise<void>,
) {
  const ctx = fixture()
  await withApp(ctx.services, async (app) => {
    const saved = await ctx.services.workflows.create(reference)
    const post = async (method: string, payload: object, status = 200) => {
      const result = await app.inject({ method: 'POST', url: '/api/copilot/' + method, payload, headers: csrf })
      expect(result.statusCode, result.body).toBe(status)
      if (status !== 200) expect(result.json()).not.toHaveProperty('confirmToken')
      return result.json()
    }
    await test({ ...ctx, post, library: { workflowId: saved.id, version: saved.version } })
  })
}

describe('Copilot @ references with persisted workflows', () => {
  it('only lists versioned workflow and node labels for autocomplete', async () => {
    const { services, model } = fixture()
    await withApp(services, async (app) => {
      const { id, version } = await services.workflows.create(reference)
      const response = await app.inject({ url: '/api/copilot/library' })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual([
        {
          id,
          version,
          name: reference.name,
          nodes: reference.nodes.map(({ id, type, name }) => ({ id, type, name })),
        },
      ])
      expect(model).not.toHaveBeenCalled()
    })
  })

  it('resolves draft, saved graph, equal node IDs and catalog entries in mention order, masking all model inputs', () =>
    scenario(async ({ services, model, post, library }) => {
      const get = vi.spyOn(services.workflows, 'get')
      const answer = await post('generate', {
        prompt: prompt + ' Bearer private-auth',
        workflow: current,
        analysisOnly: true,
        references: [
          { kind: 'workflow' },
          selected,
          { kind: 'workflow', ...library },
          { ...selected, ...library },
          catalogItem,
        ],
      })
      expect(answer).toEqual({ readOnly: true, summary: '比较完成' })
      expect(get).toHaveBeenCalledTimes(1)
      const [input] = model.mock.calls[0]
      expect(JSON.stringify(input)).not.toContain('private-')
      expect(input).toMatchObject({
        analysisOnly: true,
        workflow: {
          name: current.name,
          exampleInput: { order: current.name, url: expect.stringContaining('example.test/path?signature=') },
        },
        references: [
          { kind: 'workflow', source: 'current', name: current.name },
          { kind: 'node', source: 'current', node: { id: 'wait', config: { ms: 5 } } },
          {
            kind: 'workflow',
            source: 'library',
            ...library,
            definition: { name: reference.name, exampleInput: { order: reference.name } },
          },
          { kind: 'node', source: 'library', ...library, node: { id: 'wait', config: { ms: 80 } } },
          {
            kind: 'type',
            type: 'delay',
            inputs: expect.any(Array),
            outputs: expect.any(Array),
            configSchema: expect.any(Object),
          },
        ],
      })
      expect(input.references![0]).not.toHaveProperty('definition')
      expect((await services.workflows.get(library.workflowId)).definition).toEqual(reference)
    }))

  it('explains a selected node with only its two incident edges and neighbor labels from the saved graph', () =>
    scenario(async ({ model, post, library }) => {
      model.mockReturnValue({ explanation: '等待之后继续' })
      const response = await post('explain', {
        prompt,
        workflow: current,
        references: [{ ...selected, ...library }],
      })
      expect(response).toEqual({ explanation: '等待之后继续', suggestions: [] })
      const [input] = model.mock.calls[0]
      expect(input.prompt).toBe(prompt)
      const ref = input.references![0]
      expect(ref).toMatchObject({
        workflowName: reference.name,
        node: reference.nodes[1],
        configSchema: expect.any(Object),
      })
      expect(ref.edges).toEqual(reference.edges.slice(0, 2))
      expect(ref.neighbors).toEqual(
        [reference.nodes[0], reference.nodes[2]].map(({ id, name, type }) => ({ id, name, type })),
      )
      expect(ref).not.toHaveProperty('definition')
      expect(JSON.stringify(input)).not.toContain('private-')
    }))

  it('checks every referenced version, even for cached records, before asking the model', () =>
    scenario(async ({ services, model, post, library }) => {
      const latest = await services.workflows.update(library.workflowId, graph('新订单', 120), library.version)
      const references = [
        { kind: 'workflow', ...library, version: latest.version },
        { ...selected, ...library },
      ]
      const stale = await post('generate', { prompt, references }, 409)
      expect(stale.error.code).toBe('VERSION_CONFLICT')
      const target = await post(
        'modify',
        {
          prompt,
          workflow: current,
          workflowId: library.workflowId,
          expectedVersion: library.version,
          references: [catalogItem],
        },
        409,
      )
      expect(target.error.code).toBe('VERSION_CONFLICT')
      expect(model).not.toHaveBeenCalled()
    }))

  it('fails closed on missing, forged, unversioned or excessive references instead of falling back to the draft', () =>
    scenario(async ({ model, post, library }) => {
      const invalid: [object[], string][] = [
        [[{ kind: 'workflow', workflowId: library.workflowId }], 'VALIDATION_ERROR'],
        [[{ kind: 'workflow', ...library, definition: current }], 'VALIDATION_ERROR'],
        [[{ ...selected, ...library, node: current.nodes[1] }], 'VALIDATION_ERROR'],
        [[{ ...catalogItem, configSchema: {} }], 'VALIDATION_ERROR'],
        [Array(9).fill(catalogItem), 'VALIDATION_ERROR'],
        [[{ kind: 'type', nodeType: 'browser-click' }], 'UNKNOWN_NODE_TYPE'],
        [[{ ...selected, ...library, nodeId: 'deleted' }], 'MISSING_NODE'],
      ]
      for (const [references, code] of invalid) {
        const result = await post('generate', { prompt, workflow: current, references }, 400)
        expect(result.error.code).toBe(code)
      }
      const missing = await post('generate', { prompt, references: [selected] }, 400)
      expect(missing.error.code).toBe('MISSING_WORKFLOW')
      const removed = await post(
        'generate',
        { prompt, workflow: current, references: [{ ...selected, workflowId, version: 1 }] },
        404,
      )
      expect(removed.error.code).toBe('NOT_FOUND')
      expect(model).not.toHaveBeenCalled()
    }))

  it('rejects oversized context but still allows a focused node reference from the same workflow', () =>
    scenario(async ({ services, model, post }) => {
      const { id: workflowId, version } = await services.workflows.create({
        ...reference,
        exampleInput: 'x'.repeat(100_000),
      })
      const large = await post(
        'generate',
        { prompt, references: [{ kind: 'workflow', workflowId, version }] },
        400,
      )
      expect(large.error.code).toBe('CONTEXT_TOO_LARGE')
      expect(model).not.toHaveBeenCalled()
      const result = await post('generate', { prompt, references: [{ ...selected, workflowId, version }] })
      expect(result).toEqual({ readOnly: true, summary: '比较完成' })
      expect(model.mock.calls[0][0].workflow).toBeUndefined()
    }))

  it('refuses actions, complete definitions and patches when analysis was requested', () =>
    scenario(async ({ model, post, library, services }) => {
      const payload = { prompt, analysisOnly: true, workflow: current, references: [{ ...selected, ...library }] }
      for (const candidate of [
        edit,
        { definition: reference },
        { patch: [{ op: 'replace', path: '/name', value: 'Changed' }] },
      ]) {
        model.mockReturnValue(candidate)
        const rejected = await post('modify', payload, 502)
        expect(rejected.error.code).toBe('INVALID_ADAPTER_RESPONSE')
      }
      model.mockReturnValue({ definition: reference })
      const generated = await post('generate', payload, 502)
      expect(generated.error.code).toBe('INVALID_ADAPTER_RESPONSE')
      expect((await services.stats()).workflows).toBe(1)
      expect((await services.workflows.get(library.workflowId)).version).toBe(library.version)
    }))

  it('only edits the explicit target on confirmation, preserving unrelated private data and the referenced graph', () =>
    scenario(async ({ model, post, library, services }) => {
      const target = await services.workflows.create(current)
      const payload = {
        prompt,
        workflow: current,
        workflowId: target.id,
        expectedVersion: target.version,
        references: [selected, { ...selected, ...library }],
      }
      const reply = await post('modify', payload)
      expect(reply).toEqual({ readOnly: true, summary: '比较完成' })
      model.mockReturnValue({ ...edit, workflowId: library.workflowId })
      const redirected = await post('modify', payload, 502)
      expect(redirected.error.code).toBe('INVALID_ADAPTER_RESPONSE')
      model.mockReturnValue(edit)
      const proposal = await post('modify', payload)
      expect(JSON.stringify(model.mock.calls)).not.toContain('private-')
      expect(proposal).toMatchObject({
        workflowId: target.id,
        expectedVersion: target.version,
        confirmToken: expect.any(String),
      })
      expect((await services.workflows.get(target.id)).definition).toEqual(current)
      const applied = await post('apply', { confirmToken: proposal.confirmToken })
      expect(applied.workflow.id).toBe(target.id)
      expect((await services.workflows.get(target.id)).definition).toEqual(graph('草稿', 22))
      const untouched = await services.workflows.get(library.workflowId)
      expect(untouched.version).toBe(library.version)
      expect(untouched.definition).toEqual(reference)
    }))
})
