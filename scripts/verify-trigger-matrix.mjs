// Use the real scheduler, filesystem watcher and HTTP listeners, in a private database.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startStandalone } from '../packages/server/dist/standalone.js'
const tmp = await mkdtemp(join(tmpdir(), 'studio-triggers-'))
const file = join(tmp, 'triggers', 'orders.csv')
await mkdir(join(tmp, 'triggers'))
await writeFile(file, 'order')
const { app, services, triggerManager } = await startStandalone({
  database: join(tmp, 'db.sqlite'),
  port: 0,
  masterKey: crypto.randomUUID(),
})
const address = 'http://127.0.0.1:' + app.server.address().port + '/api/triggers/'
async function post(path, body) {
  const response = await fetch(address + path, {
    method: 'POST',
    headers: { 'x-studio-csrf': '1', 'content-type': 'application/json', 'idempotency-key': 'test-event-42' },
    body: JSON.stringify(body),
  })
  const data = await response.json()
  assert.equal(response.status, 202, JSON.stringify(data))
  return data
}
const configs = {
  event: { event: 'warehouse/pack' },
  webhook: {},
  interval: { intervalMs: 1200 },
  file: { path: 'orders.csv', debounceMs: 60 },
  schedule: { cron: '* * * * *', timezone: 'Asia/Shanghai' },
}
const workflows = new Map()
try {
  for (const [name, config] of Object.entries(configs)) {
    const stages = [
      ['receive', name + '-trigger', config],
      ['extract', 'template', { template: { source: name, data: '{{input}}' } }],
      ['pack', 'template', { template: { warehouse: '上海', order: 42, trigger: '{{input}}' } }],
      ['audit', 'if', { condition: 'input.order == 42' }],
      ['accept', 'template', { template: { receipt: 'SH-42', delivery: '{{input}}' } }],
      ['reject', 'template', { template: '异常订单' }],
      ['finish', 'end', {}],
    ]
    const def = {
      name: '订单审核 · ' + name,
      nodes: stages.map(([id, type, config], i) => ({
        id,
        name: id,
        type,
        config,
        position: { x: (i === 5 ? 4 : i) * 270, y: i === 5 ? 216 : 50 },
      })),
      edges: [
        ['receive', 'extract'],
        ['extract', 'pack'],
        ['pack', 'audit'],
        ['audit', 'accept', 'true'],
        ['audit', 'reject', 'false'],
        ['accept', 'finish'],
        ['reject', 'finish'],
      ].map(([source, target, sourceHandle], i) => ({ id: 'e' + i, source, target, sourceHandle })),
    }
    const workflow = await services.workflows.create(def)
    await services.workflows.activate(workflow.id, workflow.version, true)
    workflows.set(name, workflow)
  }
  await triggerManager.refresh()
  const event = await post('event', { name: 'warehouse/pack', payload: { id: 42 } })
  assert.equal(event.started, 1)
  const path = 'webhook/' + workflows.get('webhook').id
  const start = await post(path, { id: 42 })
  assert.equal((await post(path, { id: 42 })).id, start.id)
  await writeFile(file, 'order\nSH-42')
  const deadline = Date.now() + 78000
  while (workflows.size && Date.now() < deadline) {
    for (const [name, workflow] of workflows) {
      const runs = await services.runs.list({ workflowId: workflow.id, page: 1, pageSize: 10 })
      const run = runs.items.find((r) => r.state === 'SUCCESS' || r.state === 'FAILED')
      if (!run) continue
      assert.equal(run.state, 'SUCCESS', JSON.stringify(run.error))
      const result = await services.runs.get(run.id)
      assert.equal(result.output.receipt, 'SH-42')
      assert.equal(result.output.delivery.trigger.source, name)
      assert.deepEqual(result.output.delivery.trigger.data, result.input)
      assert.equal(result.nodes.filter((n) => n.state === 'SUCCESS').length, 6)
      const { input } = result
      if (name === 'file') assert.equal(input.path, 'orders.csv')
      if (name === 'schedule') assert.equal(input.timezone, 'Asia/Shanghai')
      if (name === 'interval') assert.equal(input.intervalMs, 1200)
      if (name === 'event') assert.equal(input.payload.id, 42)
      if (name === 'webhook') assert.equal(input.body.id, 42)
      await services.workflows.activate(workflow.id, workflow.version, false)
      workflows.delete(name)
      console.log(name + '-trigger passed')
    }
    if (workflows.size) await sleep(200)
  }
  assert.deepEqual([...workflows.keys()], [])
} finally {
  await app.close()
  await rm(tmp, { recursive: true, force: true })
}
