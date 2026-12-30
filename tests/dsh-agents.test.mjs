import assert from 'node:assert/strict'
import test from 'node:test'
import { createDshAgentAdapters, createDshAgentDirectory } from '../dsh/agents.js'

// These are fake-ctx contract tests, not live DSH/model integration tests.
// They pin the official 0.3.0-rc.5 and 0.4.0-rc.1 request/result and cleanup shapes without
// claiming provider behavior, model quality, side effects, or real token usage.

function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function adapterRequest(input, signal = new AbortController().signal) {
  return { runId: 'run-1', nodeId: 'node-1', signal, input }
}

function completed(output = 'done', extra = {}) {
  return { output: [{ type: 'text', text: output }], stopReason: 'completed', ...extra }
}

function fakeContext(result = completed()) {
  const parent = { id: 'parent', session: {} }
  const child = {
    id: 'child',
    inbox: { nextStep: [], nextTurn: [] },
    cancelCalls: [],
    cancel(cause) {
      this.cancelCalls.push(cause)
    },
  }
  const activation = {
    childId: 'child',
    name: 'agent-1',
    result: Promise.resolve(result),
    disposeCalls: 0,
    async dispose() {
      this.disposeCalls += 1
    },
  }
  const specs = []
  const turnListeners = new Set()
  const skillDefinition = {
    name: 'research',
    description: 'Research',
    provider: 'files',
    source: 'custom',
    content: 'Use real sources',
    invocation: { modelInvocable: true, userInvocable: true },
  }
  const skillCalls = { list: [], get: [], execute: 0 }
  const ctx = {
    subagents: {
      async startActivation(spec) {
        specs.push(spec)
        return activation
      },
    },
    agents: { get: (id) => (id === child.id ? child : undefined) },
    on(name, listener) {
      assert.equal(name, 'agent/turn-stopping')
      turnListeners.add(listener)
      return () => turnListeners.delete(listener)
    },
    skills: {
      async list(options) {
        skillCalls.list.push(options)
        return [skillDefinition]
      },
      async get(name, options) {
        skillCalls.get.push({ name, options })
        return skillDefinition
      },
      async executeSkill() {
        skillCalls.execute += 1
        throw new Error('must not call fictional executeSkill')
      },
    },
  }
  return { ctx, parent, child, activation, specs, turnListeners, skillCalls, skillDefinition }
}

test('Agent maps preset, model, prompt, tools and skills to a real caller activation', async () => {
  const f = fakeContext(completed('agent answer'))
  const { agent } = createDshAgentAdapters(f.ctx, {
    parent: f.parent,
    agentOptions: { provider: 'model-provider', maxTokens: 500 },
  })
  const request = adapterRequest({
    agent: 'researcher',
    prompt: 'Inspect the repository',
    model: 'model-x',
    tools: ['bash', 'read'],
    skills: ['research'],
    maxTurns: 3,
  })
  const response = await agent.run(request)
  assert.equal(f.specs.length, 1)
  const spec = f.specs[0]
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.parent, f.parent)
  assert.equal(spec.agentPreset, 'researcher')
  assert.deepEqual(spec.agentOptions, { provider: 'model-provider', maxTokens: 500, model: 'model-x' })
  assert.equal(spec.delivery, 'caller')
  assert.equal(spec.signal.aborted, false)
  assert.deepEqual(spec.prompt, [{ type: 'text', text: spec.prompt[0].text }])
  assert.match(spec.prompt[0].text, /Inspect the repository/)
  assert.match(spec.prompt[0].text, /bash, read/)
  assert.match(spec.prompt[0].text, /actual DSH skill tool/)
  assert.match(spec.prompt[0].text, /turn budget is 3/)
  assert.equal('tools' in spec, false)
  assert.equal('skills' in spec, false)
  assert.equal('maxTurns' in spec, false)
  assert.deepEqual(response, { output: 'agent answer' })
  assert.equal(Object.hasOwn(response, 'tokens'), false)
  assert.equal(f.activation.disposeCalls, 1)
  assert.equal(f.turnListeners.size, 0)
})

test('Agent prefers a real structured result and still omits token usage', async () => {
  const f = fakeContext(completed('ignored prose', { structured: { count: 2 } }))
  const { agent } = createDshAgentAdapters(f.ctx, { parent: f.parent })
  const response = await agent.run(adapterRequest({ agent: 'researcher', prompt: 'Count' }))
  assert.deepEqual(response, { output: { count: 2 } })
  assert.equal('tokens' in response, false)
})

test('Agent rejects non-completed stopReason instead of returning partial output', async () => {
  const f = fakeContext({
    output: [{ type: 'text', text: 'partial' }],
    stopReason: 'error',
    diagnostic: 'model failed',
  })
  const { agent } = createDshAgentAdapters(f.ctx, { parent: f.parent })
  await assert.rejects(
    agent.run(adapterRequest({ agent: 'researcher', prompt: 'Work' })),
    (error) =>
      error.code === 'DSH_AGENT_STOPPED' &&
      /model failed/.test(error.message) &&
      /partial output was not accepted/.test(error.message),
  )
  assert.equal(f.activation.disposeCalls, 1)
})

test('Agent cancellation disposes the published activation and reports uncertain effects', async () => {
  const pending = deferred()
  const f = fakeContext()
  f.activation.result = pending.promise
  const { agent } = createDshAgentAdapters(f.ctx, { parent: f.parent })
  const controller = new AbortController()
  const running = agent.run(adapterRequest({ agent: 'researcher', prompt: 'Work' }, controller.signal))
  while (f.specs.length === 0) await Promise.resolve()
  controller.abort(new Error('caller stopped'))
  await assert.rejects(
    running,
    (error) => error.code === 'DSH_AGENT_ABORTED' && /side effects are uncertain/.test(error.message),
  )
  assert.equal(f.activation.disposeCalls, 1)
})

test('Agent timeout disposes and does not claim a known final outcome', async () => {
  const pending = deferred()
  const f = fakeContext()
  f.activation.result = pending.promise
  const { agent } = createDshAgentAdapters(f.ctx, { parent: f.parent, timeoutMs: 5 })
  await assert.rejects(
    agent.run(adapterRequest({ agent: 'researcher', prompt: 'Work' })),
    (error) =>
      error.name === 'TimeoutError' &&
      error.code === 'DSH_AGENT_TIMEOUT' &&
      /final outcome and external side effects are uncertain/.test(error.message),
  )
  assert.equal(f.activation.disposeCalls, 1)
})

test('maxTurns cancels only queued continuation and removes its listener', async () => {
  const pending = deferred()
  const f = fakeContext()
  f.activation.result = pending.promise
  f.child.inbox.nextTurn.push({ id: 'follow-up' })
  f.child.cancel = function (cause) {
    this.cancelCalls.push(cause)
    pending.resolve({ output: [], stopReason: 'aborted' })
  }
  const { agent } = createDshAgentAdapters(f.ctx, { parent: f.parent })
  const running = agent.run(adapterRequest({ agent: 'researcher', prompt: 'Work', maxTurns: 2 }))
  while (f.turnListeners.size === 0) await Promise.resolve()
  const stop = [...f.turnListeners][0]
  stop({ agent: f.child, turn: 1 })
  assert.equal(f.child.cancelCalls.length, 0)
  stop({ agent: f.child, turn: 2 })
  await assert.rejects(running, (error) => error.code === 'DSH_AGENT_MAX_TURNS')
  assert.deepEqual(f.child.cancelCalls[0], { kind: 'hook', reason: 'Workflow turn budget 2 reached' })
  assert.equal(f.turnListeners.size, 0)
  assert.equal(f.activation.disposeCalls, 1)
})

test('Skill verifies list/get and delegates name plus parameters to an Agent', async () => {
  const f = fakeContext(completed('non-deterministic skill answer'))
  const { skill } = createDshAgentAdapters(f.ctx, { parent: f.parent, agentPreset: 'skilled' })
  const response = await skill.execute(
    adapterRequest({ skill: 'research', parameters: { query: 'DSH', limit: 2 } }),
  )
  assert.equal(f.skillCalls.list.length, 1)
  assert.equal(f.skillCalls.get[0].name, 'research')
  assert.equal(f.skillCalls.get[0].options.scope, f.parent)
  assert.equal(f.skillCalls.get[0].options.signal.aborted, false)
  assert.equal(f.skillCalls.execute, 0)
  assert.equal(f.specs.length, 1)
  assert.equal(f.specs[0].agentPreset, 'skilled')
  assert.equal(f.specs[0].delivery, 'caller')
  const prompt = f.specs[0].prompt[0].text
  assert.match(prompt, /skill tool to load the exact skill "research"/)
  assert.match(prompt, /"query":"DSH"/)
  assert.match(prompt, /"limit":2/)
  assert.match(prompt, /non-deterministic Agent-mediated invocation/)
  assert.deepEqual(response, {
    skill: 'research',
    nonDeterministic: true,
    output: 'non-deterministic skill answer',
    childId: 'child',
  })
  assert.equal(f.activation.disposeCalls, 1)
})

test('Skill requests structured output and rejects a completed result that lacks it', async () => {
  const outputSchema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }
  const missing = fakeContext(completed('prose instead'))
  const missingAdapter = createDshAgentAdapters(missing.ctx, {
    parent: missing.parent,
    skillOutputSchema: outputSchema,
  })
  await assert.rejects(
    missingAdapter.skill.execute(adapterRequest({ skill: 'research', parameters: {} })),
    (error) => error.code === 'DSH_SKILL_STRUCTURED_OUTPUT_MISSING',
  )
  assert.deepEqual(missing.specs[0].outputSchema, outputSchema)
  assert.equal(missing.activation.disposeCalls, 1)

  const present = fakeContext(completed('', { structured: { answer: 'verified' } }))
  present.ctx.subagents.getProvider = () => ({ capabilities: { outputSchema: true } })
  const presentAdapter = createDshAgentAdapters(present.ctx, {
    parent: present.parent,
    skillOutputSchema: outputSchema,
  })
  const response = await presentAdapter.skill.execute(adapterRequest({ skill: 'research', parameters: {} }))
  assert.deepEqual(response.output, { answer: 'verified' })
})

test('DSH 0.4 refuses unsupported structured skill output before starting a child', async () => {
  const f = fakeContext()
  f.ctx.subagents.getProvider = (name) => {
    assert.equal(name, 'spawn')
    return { capabilities: { agentOptions: true, agentPreset: true, depthLimit: true } }
  }
  const { skill } = createDshAgentAdapters(f.ctx, { parent: f.parent, skillOutputSchema: { type: 'object' } })
  await assert.rejects(skill.execute(adapterRequest({ skill: 'research' })), {
    code: 'DSH_SKILL_STRUCTURED_OUTPUT_UNAVAILABLE',
  })
  assert.equal(f.specs.length, 0)
  const plain = createDshAgentAdapters(f.ctx, { parent: f.parent })
  await plain.skill.execute(adapterRequest({ skill: 'research' }))
  assert.equal('outputSchema' in f.specs[0], false)
})

test('remote-only skill discovery and execution follow the DSH 0.4 host policy', async () => {
  const f = fakeContext()
  const remote = { kind: 'directory', path: '/project', host: 'alpha' }
  const local = { kind: 'directory', path: '/local' }
  const entries = [
    { ...f.skillDefinition, resourceBase: remote },
    { name: 'local', resourceBase: local },
    { name: 'other', resourceBase: { ...remote, host: 'beta' } },
    { name: 'online', resourceBase: { kind: 'url', url: 'https://example.org/' } },
    { name: 'runtime' },
  ]
  f.ctx.workingDirectory = { host: () => ({ id: 'alpha', cwd: '/project' }) }
  f.ctx.execHostPolicy = {
    canSwitchHosts: (session) => {
      assert.equal(session, f.parent.session)
      return false
    },
  }
  f.ctx.skills.list = async (lookup) => {
    f.skillCalls.list.push(lookup)
    return entries
  }
  const directory = createDshAgentDirectory(f.ctx, { parent: f.parent })
  assert.deepEqual(
    (await directory.listSkills()).map((s) => s.name),
    ['research', 'online', 'runtime'],
  )
  assert.equal(f.skillCalls.list[0].hostIsOnlyMachine, true)
  const { skill } = createDshAgentAdapters(f.ctx, { parent: f.parent })
  await assert.rejects(skill.execute(adapterRequest({ skill: 'local' })), { code: 'DSH_SKILL_UNAVAILABLE' })
  assert.equal(f.skillCalls.get.length, 0)
  // Resource location can change between discovery and load.
  f.skillDefinition.resourceBase = local
  await assert.rejects(skill.execute(adapterRequest({ skill: 'research' })), { code: 'DSH_SKILL_UNAVAILABLE' })
  assert.equal(f.specs.length, 0)
  f.skillDefinition.resourceBase = remote
  await skill.execute(adapterRequest({ skill: 'research' }))
  assert.equal(f.skillCalls.get.at(-1).options.hostIsOnlyMachine, true)
  assert.equal(f.specs.length, 1)
  delete f.ctx.execHostPolicy
  assert.equal((await directory.listSkills()).length, entries.length)
  assert.equal('hostIsOnlyMachine' in f.skillCalls.list.at(-1), false)
})

test('Skill rejects unknown or model-disabled skills before starting an Agent', async () => {
  const unknown = fakeContext()
  unknown.ctx.skills.list = async () => []
  const unknownAdapter = createDshAgentAdapters(unknown.ctx, { parent: unknown.parent })
  await assert.rejects(
    unknownAdapter.skill.execute(adapterRequest({ skill: 'research', parameters: {} })),
    (error) => error.code === 'DSH_SKILL_UNAVAILABLE' && /unknown or not model-invocable/.test(error.message),
  )
  assert.equal(unknown.specs.length, 0)

  const disabled = fakeContext()
  disabled.skillDefinition.invocation.modelInvocable = false
  const disabledAdapter = createDshAgentAdapters(disabled.ctx, { parent: disabled.parent })
  await assert.rejects(
    disabledAdapter.skill.execute(adapterRequest({ skill: 'research', parameters: {} })),
    /not model-invocable/,
  )
  assert.equal(disabled.specs.length, 0)
})

test('missing DSH capabilities fail unavailable and an already-aborted request starts nothing', async () => {
  const parent = { id: 'parent' }
  const noSubagents = createDshAgentAdapters({}, { parent })
  await assert.rejects(
    noSubagents.agent.run(adapterRequest({ agent: 'researcher', prompt: 'Work' })),
    (error) => error.code === 'DSH_AGENT_UNAVAILABLE' && /startActivation/.test(error.message),
  )
  await assert.rejects(
    noSubagents.skill.execute(adapterRequest({ skill: 'research', parameters: {} })),
    (error) => error.code === 'DSH_SKILL_UNAVAILABLE' && /no direct executeSkill API/.test(error.message),
  )

  const f = fakeContext()
  const controller = new AbortController()
  controller.abort(new Error('already stopped'))
  const { agent } = createDshAgentAdapters(f.ctx, { parent: f.parent })
  await assert.rejects(
    agent.run(adapterRequest({ agent: 'researcher', prompt: 'Work' }, controller.signal)),
    /uncertain/,
  )
  assert.equal(f.specs.length, 0)
  assert.equal(f.activation.disposeCalls, 0)
})

test('cleanup failures are surfaced rather than converted to success', async () => {
  const f = fakeContext()
  f.activation.dispose = async () => {
    throw new Error('dispose failed')
  }
  const { agent } = createDshAgentAdapters(f.ctx, { parent: f.parent })
  await assert.rejects(
    agent.run(adapterRequest({ agent: 'researcher', prompt: 'Work' })),
    (error) => error.code === 'DSH_AGENT_CLEANUP_FAILED' && /dispose failed/.test(error.message),
  )
})

test('resolves only live top-level parents, rejects ambiguity and never substitutes a different session', async () => {
  const f = fakeContext()
  const second = { id: 'second', session: { header: { agentPreset: 'standard' } } }
  const entries = new Map(
    [f.parent, second, { id: 'child', session: { header: { origin: 'subagent' } } }].map((agent) => [
      agent.id,
      agent,
    ]),
  )
  f.ctx.agents = { list: () => [...entries.values()], get: (id) => entries.get(id) }
  const directory = createDshAgentDirectory(f.ctx)
  assert.deepEqual(
    (await directory.listAgents()).parents.map((item) => item.id),
    ['parent', 'second'],
  )
  await assert.rejects(directory.parent(adapterRequest({})), { code: 'DSH_AGENT_UNAVAILABLE' })
  assert.equal(await directory.parent(adapterRequest({ parentId: 'second' })), second)
  await directory.listSkills('second')
  assert.equal(f.skillCalls.list.at(-1).scope, second)
  entries.delete('second')
  await assert.rejects(directory.parent(adapterRequest({ parentId: 'second' })), { code: 'DSH_AGENT_UNAVAILABLE' })
  assert.equal(await directory.parent(adapterRequest({})), f.parent)
})
