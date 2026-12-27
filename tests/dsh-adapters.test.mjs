import assert from 'node:assert/strict'
import test from 'node:test'
import { createDshModelAdapter, createDshCopilotServices } from '../dsh/adapters.js'

const request = (input = {}) => ({
  runId: 'run',
  nodeId: 'node',
  signal: new AbortController().signal,
  input: { model: 'model-a', userPrompt: 'hello', ...input },
})

test('collects official DSH text chunks and disjoint token usage', async () => {
  const ctx = {
    llm: {
      async *stream(options) {
        assert.equal(options.provider, 'deepseek-official')
        assert.equal(options.messages[0].content[0].text, 'hello')
        yield { type: 'text-delta', index: 0, text: 'hello ' }
        yield { type: 'text-delta', index: 0, text: 'world' }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, totalTokens: 15 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const result = await createDshModelAdapter(ctx).generate(request())
  assert.deepEqual(result, { output: 'hello world', tokens: 15 })
})

test('raises terminal provider failures instead of returning partial output', async () => {
  const ctx = {
    llm: {
      async *stream() {
        yield { type: 'text-delta', index: 0, text: 'partial' }
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'provider failed', code: 'FAIL' } } }
      },
    },
  }
  await assert.rejects(createDshModelAdapter(ctx).generate(request()), /provider failed/)
})

test('requires a finish event and valid JSON when requested', async () => {
  const missingFinish = {
    llm: {
      async *stream() {
        yield { type: 'text-delta', text: '{}' }
      },
    },
  }
  await assert.rejects(createDshModelAdapter(missingFinish).generate(request()), /without a finish event/)
  const invalidJson = {
    llm: {
      async *stream() {
        yield { type: 'text-delta', text: 'not-json' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  await assert.rejects(
    createDshModelAdapter(invalidJson).generate(request({ outputFormat: 'json' })),
    /valid JSON/,
  )
})

test('Copilot discovers an actual provider model and validates no fake fallback', async () => {
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'test-provider', name: 'Test' }],
      listModels: async () => [{ id: 'test-model', name: 'Test model' }],
      async *stream(options) {
        assert.equal(options.provider, 'test-provider')
        assert.equal(options.model, 'test-model')
        yield { type: 'text-delta', text: '{"name":"A real model proposal"}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const copilot = createDshCopilotServices(ctx, createDshModelAdapter(ctx))
  assert.deepEqual(await copilot.generate({ prompt: 'create a workflow' }), {
    definition: { name: 'A real model proposal' },
    summary: '已生成工作流定义，请检查节点、连线和配置后确认应用。',
  })
})

test('Copilot explains workflows and diagnoses executions through the model stream', async () => {
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'test-provider', name: 'Test' }],
      listModels: async () => [{ id: 'test-model', name: 'Test model' }],
      async *stream(options) {
        if (options.system.startsWith('Explain')) yield { type: 'text-delta', text: '这是一个测试工作流。' }
        else {
          assert.ok(options.messages[0].content[0].text.includes('"state":"FAILED"'))
          yield { type: 'text-delta', text: '{"explanation":"HTTP 节点失败。","suggestions":["检查服务"]}' }
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const copilot = createDshCopilotServices(ctx, createDshModelAdapter(ctx))
  assert.deepEqual(await copilot.explain({ workflow: { name: 'Example' } }), {
    explanation: '这是一个测试工作流。',
    suggestions: [],
  })
  assert.deepEqual(await copilot.debug({ workflow: { name: 'Example' }, run: { state: 'FAILED' }, logs: [] }), {
    explanation: 'HTTP 节点失败。',
    suggestions: ['检查服务'],
  })
})

test('reads optional Cordis services at request time and forwards the same cancellation signal', async () => {
  const controller = new AbortController()
  let calls = 0
  const ctx = {
    get(name) {
      return name === 'llm' ? this.runtime : undefined
    },
    get llm() {
      throw Error('Cordis direct property access requires injection')
    },
  }
  const adapter = createDshModelAdapter(ctx, { dynamic: true })
  const copilot = createDshCopilotServices(ctx, adapter)
  ctx.runtime = {
    listProviders: () => [{ id: 'fixture' }],
    listModels: async () => [{ id: 'test' }],
    async *stream(options) {
      calls++
      assert.equal(options.signal, controller.signal)
      controller.abort(new Error('caller cancelled'))
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  await assert.rejects(copilot.explain({ workflow: {}, signal: controller.signal }), /caller cancelled/)
  await assert.rejects(copilot.generate({ prompt: 'test', signal: controller.signal }), /caller cancelled/)
  assert.equal(calls, 1)
})

test('Copilot sends the action protocol and preserves structured responses for server validation', async () => {
  const result = {
    actions: [{ tool: 'update_workflow', changes: { name: 'New' } }, { tool: 'validate_workflow' }],
  }
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'fixture' }],
      listModels: async () => [{ id: 'local' }],
      async *stream(options) {
        assert.match(options.system, /update_workflow/)
        assert.match(options.system, /optimize_workflow/)
        yield { type: 'text-delta', text: JSON.stringify(result) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const copilot = createDshCopilotServices(ctx, createDshModelAdapter(ctx))
  assert.deepEqual(await copilot.modify({ workflow: { name: 'Original' }, prompt: 'rename' }), result)
})

test('Copilot prefers DSH default selection and never streams to a session-only bridge', async () => {
  const streams = []
  let providers = ['acp-codex', 'first', 'regular']
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'regular', model: 'chosen' }) },
    llm: {
      listProviders: () => providers.map((id) => ({ id })),
      listModels: async (provider) => {
        assert.ok(!provider.startsWith('acp-'))
        return [{ id: 'other' }, { id: 'chosen' }]
      },
      async *stream({ provider, model }) {
        streams.push([provider, model])
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const adapter = createDshModelAdapter(ctx)
  const copilot = createDshCopilotServices(ctx, adapter)
  await copilot.explain({ workflow: {} })
  ctx.llm.listModels = async () => []
  await assert.rejects(copilot.explain({ workflow: {} }), /No DSH model/)
  providers = ['acp-codex']
  await assert.rejects(copilot.explain({ workflow: {} }), /No DSH model/)
  await assert.rejects(
    adapter.generate({ input: { provider: 'acp-codex', model: 'test', userPrompt: 'hello' } }),
    /DSH 会话/,
  )
  assert.deepEqual(streams, [['regular', 'chosen']])
})
