// Applied only by verify-host-agents.mjs inside its disposable DSH profile.
// No remote model calls are made. A skill result requires the unique marker
// supplied by the host's real skill tool in the following model request.
const { LlmAdapter } = await import(process.env.DSH_TEST_LLM_MODULE_URL)
export const name = 'workflow-local-fixture'
export const inject = ['llm', 'agents', 'skills']
class FixtureModel extends LlmAdapter {
  async listModels(provider) {
    return [
      { provider, id: 'studio-record', name: 'Recording test model', inputModalities: ['text'] },
      { provider, id: 'studio-local', name: 'Isolated test model', inputModalities: ['text'] },
    ]
  }
  async *stream(options) {
    options.signal?.throwIfAborted()
    const messages = JSON.stringify(options.messages)
    const tool = messages.includes('load the exact skill') && messages.includes('workflow-demo-skill')
    const loaded = messages.includes('STUDIO_FIXTURE_BODY_123')
    const recording = messages.includes('Top10 仓库') && options.tools?.some((t) => t.name === 'recording_browser')
    if ((recording || tool) && !loaded && !messages.includes('tool-call')) {
      const id = recording ? 'fixture-record-call' : 'fixture-skill-call'
      const name = recording ? 'recording_browser' : 'skill'
      const args = JSON.stringify(
        recording ? { url: 'https://github.com/trending?since=weekly' } : { name: 'workflow-demo-skill' },
      )
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const design = messages.includes('Create a manual workflow')
    const proposed = {
      name: 'Local proposal',
      nodes: [{ id: 'entry', type: 'manual-trigger', name: 'Start', position: { x: 0, y: 0 } }],
      edges: [],
    }
    const proposal = {
      summary: '建立每日汇总工作流，先手动触发，再等待一秒。',
      actions: [
        {
          tool: 'create_workflow',
          definition: {
            ...proposed,
            name: '每日汇总',
            nodes: [
              { ...proposed.nodes[0], name: '手动触发' },
              { id: 'delay', name: '等待一秒', type: 'delay', position: { x: 288, y: 0 }, config: { ms: 1000 } },
            ],
            edges: [{ id: 'e1', source: 'entry', target: 'delay', sourceHandle: 'default' }],
          },
        },
        { tool: 'validate_workflow' },
      ],
    }
    if (messages.includes('增加一次延时')) {
      proposal.summary = '在等待一秒之后再等待两秒。'
      proposal.actions = [
        { tool: 'disconnect_nodes', edgeId: 'exit_link' },
        {
          tool: 'add_node',
          node: {
            id: 'delay2',
            name: '等待两秒',
            type: 'delay',
            position: { x: 288, y: 144 },
            config: { ms: 2000 },
          },
        },
        { tool: 'connect_nodes', edge: { id: 'e2', source: 'delay', target: 'delay2', sourceHandle: 'default' } },
        { tool: 'connect_nodes', edge: { id: 'e3', source: 'delay2', target: 'end', sourceHandle: 'default' } },
        { tool: 'validate_workflow' },
      ]
    }
    const text = messages.includes('STUDIO_WEEKLY_TOP_TEN')
      ? 'RECORDER_READ_CONFIRMED'
      : messages.includes('生成每日汇总') || messages.includes('增加一次延时')
        ? JSON.stringify(proposal)
        : design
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
