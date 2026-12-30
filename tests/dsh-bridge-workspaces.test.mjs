import assert from 'node:assert/strict'
import test from 'node:test'
import { createDshAgentDirectory, createDshAgentAdapters } from '../dsh/agents.js'
import { createDshCatalogServices, createDshModelAdapter } from '../dsh/adapters.js'
import { createDshWorkspaces } from '../dsh/workspaces.js'

const provider = 'acp-local-alias'
const sid = 'bound'
const none = { models: false, copilot: false, agents: false, skills: false }
function fixture() {
  const activations = []
  const parent = {
    id: sid,
    session: { header: { origin: 'user' }, requestHeader: () => ({ config: { provider } }) },
    model: { current: () => ({ provider, model: 'selected' }) },
  }
  const ctx = {
    get(key) {
      return this[key]
    },
    agents: { list: () => [parent], get: (id) => (id === sid ? parent : undefined) },
    llm: {
      listProviders: () => [{ id: provider }],
      listModels: () => assert.fail('ACP model discovery is not direct'),
      stream: () => assert.fail('ACP stream must be owned by DSH'),
    },
    agentBridgeV1: {
      version: 1,
      describe: (p) => (p === provider ? { engine: 'claude' } : undefined),
      canDispatch: async (p, id) => p === provider && id === sid,
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      list: () => [{ id: 'w', title: '工作区', sessionIds: [sid, 'cold'] }],
    },
    sessionController: {
      create() {},
      rename() {},
      list: async () => ({
        items: [
          {
            sessionId: 'cold',
            projections: { values: { title: '未打开', modelSelection: { next: { provider } } } },
          },
        ],
      }),
    },
    subagents: {
      async startActivation(spec) {
        activations.push(spec)
        return {
          childId: 'child',
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }),
          dispose() {},
        }
      },
    },
    skills: { list: () => [{ name: 'example' }], get: () => ({ name: 'example' }) },
  }
  const workspaces = createDshWorkspaces(ctx)
  const directory = createDshAgentDirectory(ctx, { workspaces })
  const adapters = createDshAgentAdapters(ctx, { parent: directory.parent })
  const catalog = createDshCatalogServices(ctx, { directory })
  const request = {
    runId: 'run',
    nodeId: 'node',
    signal: new AbortController().signal,
    input: { parentId: sid, prompt: 'test', skill: 'example', parameters: {} },
  }
  return { ctx, parent, workspaces, catalog, adapters, activations, request }
}

test('Agent Bridge labels live and persisted sessions and allows host delegation only', async () => {
  const { ctx, parent, workspaces, catalog, adapters, activations, request } = fixture()
  assert.deepEqual(await catalog.availability(), { ...none, agents: true, skills: true })
  const [workspace] = await workspaces.list(request.signal)
  assert.deepEqual(workspace.sessions, [
    { id: sid, title: sid, engine: 'Claude Code' },
    { id: 'cold', title: '未打开', engine: 'Claude Code' },
  ])
  const list = await catalog.listAgents()
  assert.equal(list.available, true)
  assert.match(list.parents[0].name, /Claude Code/)
  assert.equal(list.parents[0].unavailable, false)
  assert.equal((await adapters.agent.run(request)).output, 'ok')
  assert.equal((await adapters.skill.execute(request)).output, 'ok')
  assert.equal(activations.length, 2)
  for (const spec of activations) {
    assert.equal(spec.parent, parent)
    assert.equal(spec.provider, 'spawn')
    assert.equal(spec.delivery, 'caller')
  }
  assert.deepEqual(await catalog.listModels(), [])
  await assert.rejects(
    createDshModelAdapter(ctx).generate({ input: { provider, model: 'selected', userPrompt: 'hello' } }),
    /DSH 会话/,
  )
})

test('workspace listings resolve the 0.4 default environment and retain 0.3 paths', async () => {
  const { ctx, workspaces, request } = fixture()
  const current = { id: 'w', defaultEnvironmentId: 'e', sessionIds: [sid] }
  const stale = { id: 'deleted', defaultEnvironmentId: 'gone', path: '/stale', sessionIds: [] }
  const legacy = { id: 'old', title: 'Older', path: '/legacy', sessionIds: [] }
  let directory = '/project'
  ctx.workspaceRegistry.environments = {
    mainDirectory(id) {
      if (id !== 'e') throw Error('Environment missing')
      return directory
    },
  }
  ctx.workspaceRegistry.list = () => [stale, current, legacy]
  const [missing, active, previous] = await workspaces.list(request.signal)
  assert.equal(missing.path, undefined)
  assert.equal(missing.title, 'deleted')
  assert.equal(active.path, '/project')
  assert.equal(active.title, '/project')
  assert.deepEqual(
    active.sessions.map((s) => s.id),
    [sid],
  )
  assert.equal(previous.path, '/legacy')
  assert.equal(previous.title, 'Older')
  directory = '/replacement'
  assert.equal((await workspaces.list(request.signal))[1].path, directory)
})

test('Agent and Skill recheck Bridge connectivity when the node executes', async () => {
  const { ctx, catalog, adapters, activations, request } = fixture()
  assert.equal((await catalog.availability()).agents, true)
  ctx.agentBridgeV1.canDispatch = async () => false
  assert.deepEqual(await catalog.availability(), none)
  const list = await catalog.listAgents()
  assert.equal(list.available, false)
  assert.equal(list.parents[0].unavailable, true)
  await assert.rejects(adapters.agent.run(request), /Agent Bridge/)
  await assert.rejects(adapters.skill.execute(request), /Agent Bridge/)
  assert.deepEqual(activations, [])
})

test('Unknown, unregistered, stale and mismatched Bridge sessions cannot enable capabilities', async () => {
  for (const configure of [
    (ctx) => delete ctx.agentBridgeV1,
    (ctx) => (ctx.agentBridgeV1.version = 2),
    (ctx) => (ctx.agentBridgeV1.describe = () => undefined),
    (ctx) =>
      (ctx.agentBridgeV1.canDispatch = async () => {
        throw Error('offline')
      }),
    (ctx) => (ctx.llm.listProviders = () => []),
    (ctx) => ctx.workspaceRegistry.archivedSessionIds.push(sid),
    (_, parent) => (parent.session.requestHeader = () => ({ config: { provider: 'acp-different' } })),
    (ctx) =>
      (ctx.agentBridgeV1.canDispatch = async () => {
        ctx.agents.get = () => undefined
        return true
      }),
  ]) {
    const { ctx, parent, catalog } = fixture()
    configure(ctx, parent)
    assert.deepEqual(await catalog.availability(), none)
  }
})

test('DSH workspace support and a saved default cannot substitute for a configured model', async () => {
  const { ctx, parent, catalog } = fixture()
  parent.model.current = () => ({ provider: 'local', model: 'selected' })
  ctx.agentDefaultModel = { currentSelection: parent.model.current }
  ctx.llm.listProviders = () => [{ id: 'local' }]
  ctx.llm.listModels = async () => []
  assert.deepEqual(await catalog.availability(), none)
  assert.equal((await catalog.listAgents()).available, false)
})
