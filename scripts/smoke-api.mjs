import assert from 'node:assert/strict'

const base = (process.env.DSH_WORKFLOW_API ?? 'http://127.0.0.1:8787/api').replace(/\/$/, '')
const headers = { 'x-studio-csrf': '1', 'x-dsh-workflow-client': 'smoke-test' }

async function request(path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { ...headers, ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
  })
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path}: ${response.status} ${JSON.stringify(body)}`)
  return body
}

function pickNode(nodes, candidates) {
  return nodes.find((node) => candidates.includes(node.type) && node.available !== false)
}

const health = await request('/health')
assert.equal(health.status ?? health.health, 'ok', 'API health must be ok')
const nodePayload = await request('/nodes')
const nodes = Array.isArray(nodePayload) ? nodePayload : nodePayload.nodes ?? nodePayload.items
assert.ok(Array.isArray(nodes), 'Node registry response must be an array or contain nodes/items')
const trigger = pickNode(nodes, ['trigger.manual', 'manual', 'manual-trigger', 'core.manual-trigger'])
const end = pickNode(nodes, ['core.end', 'end', 'control.end'])
assert.ok(trigger, `Manual trigger unavailable; registered: ${nodes.map((node) => node.type).join(', ')}`)
assert.ok(end, `End node unavailable; registered: ${nodes.map((node) => node.type).join(', ')}`)

const definition = {
  schemaVersion: '1.0',
  name: `API smoke ${new Date().toISOString()}`,
  description: 'Created by scripts/smoke-api.mjs; executes a real manual trigger and end node.',
  tags: ['smoke', 'automated-test'],
  category: 'test',
  favorite: false,
  nodes: [
    { id: 'trigger', type: trigger.type, name: 'Manual', position: { x: 0, y: 0 }, config: { ...trigger.defaultConfig } },
    { id: 'end', type: end.type, name: 'End', position: { x: 280, y: 0 }, config: { ...end.defaultConfig } },
  ],
  edges: [{ id: 'trigger-end', source: 'trigger', target: 'end' }],
}

const created = await request('/workflows', { method: 'POST', body: JSON.stringify({ definition }) })
const workflow = created.workflow ?? created
assert.ok(workflow.id, 'Created workflow must have an id')
try {
  const started = await request(`/workflows/${workflow.id}/run`, {
    method: 'POST', body: JSON.stringify({ input: { smoke: true }, idempotencyKey: `smoke-${Date.now()}` }),
  })
  const initialRun = started.run ?? started
  assert.ok(initialRun.id, 'Run must have an id')
  let run = initialRun
  const deadline = Date.now() + 30_000
  while (!['SUCCESS', 'FAILED', 'CANCELLED'].includes(run.state) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    const payload = await request(`/runs/${initialRun.id}`)
    run = payload.run ?? payload
  }
  assert.equal(run.state, 'SUCCESS', `Smoke run did not succeed: ${run.error ?? run.state}`)
  const logs = await request(`/runs/${initialRun.id}/logs`)
  assert.ok(Array.isArray(logs) || Array.isArray(logs.logs) || Array.isArray(logs.items), 'Execution logs must be readable')
  console.log(JSON.stringify({ ok: true, workflowId: workflow.id, runId: initialRun.id, state: run.state }, null, 2))
} finally {
  await request(`/workflows/${workflow.id}`, { method: 'DELETE' }).catch((error) => {
    console.warn(`Smoke cleanup failed for ${workflow.id}: ${error.message}`)
  })
}
