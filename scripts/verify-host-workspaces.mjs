import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

// Only called by the disposable host exercise with the offline provider.
export async function verifyHostWorkspaces({ page, base, get, post, parentId }) {
  const url = 'dsh/workspaces'
  const catalog = await get(url)
  assert.equal(catalog.available, true, 'Workspace services should be present')
  const space = catalog.items.find((w) => w.sessions.some((s) => s.id === parentId))
  assert.ok(space, 'Initial host session should belong to a workspace')
  const patch = async (path, data) => {
    const response = await page.request.patch(base + path, { data, headers: { 'x-studio-csrf': '1' } })
    const body = await response.json()
    assert.equal(response.status(), 200, body.error?.message)
    return body
  }
  const setDefault = (workspaceId) => patch(url + '/default', { workspaceId })
  const name = '发运记录检查'
  const definition = {
    name,
    nodes: [
      ['manual-trigger', {}],
      ['agent', { agent: 'standard', prompt: 'ping' }],
      ['skill', { skill: 'workflow-demo-skill', parameters: { input: 'ping' } }],
      ['end', {}],
    ].map(([type, config], i) => ({ id: 'step' + i, name: type, type, config, position: { x: i * 264, y: 0 } })),
    edges: [1, 2, 3].map((i) => ({ id: 'edge' + i, source: 'step' + (i - 1), target: 'step' + i })),
  }
  await setDefault(space.id)
  try {
    const saved = await post('workflows', { definition }, 201)
    async function run(version) {
      const { id } = await post(
        'workflows/' + saved.id + '/run',
        { expectedVersion: version, confirmRisk: true },
        202,
      )
      for (let attempt = 0; attempt < 150; attempt++) {
        const detail = await get('runs/' + id)
        if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(detail.state)) {
          assert.equal(detail.state, 'SUCCESS', JSON.stringify(detail.nodes.map((n) => [n.nodeId, n.error])))
          const state = await get(url + '?workflowId=' + saved.id)
          const sessions = state.items.find((w) => w.id === space.id).sessions
          return { id: state.automatic[space.id], sessions }
        }
        await delay(100)
      }
      throw Error('Workspace run timed out')
    }
    const first = await run(saved.version)
    assert.ok(first.id && first.id !== parentId)
    assert.equal(first.sessions.find((s) => s.id === first.id)?.title, name)
    const next = await run(saved.version)
    assert.equal(first.id, next.id)
    assert.equal(first.sessions.length, next.sessions.length)
    const changed = await patch('workflows/' + saved.id, {
      definition: {
        ...saved.definition,
        settings: { ...saved.definition.settings, workspaceId: space.id, sessionId: parentId },
      },
      expectedVersion: saved.version,
    })
    await setDefault(null)
    const explicit = await run(changed.version)
    assert.equal(explicit.sessions.length, next.sessions.length)
    assert.equal(
      explicit.sessions.find((s) => s.id === parentId)?.title,
      space.sessions.find((s) => s.id === parentId).title,
    )
    console.log('Workspace default, auto-create and title, Agent/Skill reuse and existing session binding passed.')
  } finally {
    await setDefault(catalog.defaultId)
  }
}
