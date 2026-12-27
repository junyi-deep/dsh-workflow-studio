// Applied only by verify-host-agents.mjs inside its disposable DSH profile.
// No remote model calls are made. A skill result requires the unique marker
// supplied by the host's real skill tool in the following model request.
const { LlmAdapter } = await import(process.env.DSH_TEST_LLM_MODULE_URL)
export const name = 'workflow-local-fixture'
export const inject = ['llm', 'agents', 'skills']
class FixtureModel extends LlmAdapter {
  async listModels(provider) {
    return [{ provider, id: 'studio-local', name: 'Isolated test model', inputModalities: ['text'] }]
  }
  async *stream(options) {
    options.signal?.throwIfAborted()
    const messages = JSON.stringify(options.messages)
    const tool = messages.includes('load the exact skill') && messages.includes('workflow-demo-skill')
    const loaded = messages.includes('STUDIO_FIXTURE_BODY_123')
    if (tool && !loaded && !messages.includes('tool-call')) {
      const id = 'fixture-skill-call'
      const args = JSON.stringify({ name: 'workflow-demo-skill' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: 'skill', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'skill', arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const design = String(options.system ?? '').includes('Design a DSH workflow')
    const proposed = {
      name: 'Local proposal',
      nodes: [{ id: 'entry', type: 'manual-trigger', name: 'Start', position: { x: 0, y: 0 } }],
      edges: [],
    }
    const text = design
      ? JSON.stringify(proposed)
      : loaded
        ? 'SKILL_CONFIRMED_BY_TOOL'
        : tool
          ? 'SKILL_NOT_LOADED'
          : 'OFFLINE_MODEL_OK'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
export function apply(ctx) {
  ctx.llm.registerAdapter(['studio-fixture'], new FixtureModel())
  ctx.skills.register({
    name: 'workflow-demo-skill',
    description: 'For explicit test only',
    source: 'runtime',
    content: 'STUDIO_FIXTURE_BODY_123',
  })
  ctx.on('agent/created', ({ agent }) => {
    if (!agent.session.header.origin) agent.model.select({ provider: 'studio-fixture', model: 'studio-local' })
  })
}
