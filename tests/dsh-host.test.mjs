import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { WebSocket } from 'ws'
import { apply } from '../dsh/index.js'

const definition = JSON.parse(await readFile(new URL('../examples/04-parallel-join.json', import.meta.url), 'utf8'))

async function request(origin, path, init = {}) {
  const response = await fetch(`${origin}${path}`, {
    ...init,
    headers: { 'x-studio-csrf': '1', ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
  })
  const body = await response.json().catch(() => null)
  assert.ok(response.ok, `${response.status}: ${JSON.stringify(body)}`)
  return body
}

test('Host routes real API and WebSocket traffic and releases resources', { timeout: 20_000 }, async () => {
  const routes = []
  const upgrades = new Map()
  const listeners = new Map()
  let effect
  const server = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://local').pathname
    const route = routes
      .filter(([path]) => pathname === path || pathname.startsWith(`${path}/`))
      .sort((a, b) => b[0].length - a[0].length)[0]
    if (route) route[1](req, res)
    else {
      res.writeHead(404)
      res.end()
    }
  })
  server.on('upgrade', (req, socket, head) => {
    const handler = upgrades.get(new URL(req.url, 'http://local').pathname)
    if (handler) handler(req, socket, head)
    else socket.destroy()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const ctx = {
    webServer: {
      getOrigin: () => origin,
      register(route) {
        routes.push([route.path, route.handler])
        return () => {}
      },
      registerUpgrade(route) {
        upgrades.set(route.path, route.handler)
        return () => {}
      },
    },
    effect(callback) {
      effect = callback()
    },
    on(name, callback) {
      listeners.set(name, callback)
      return () => listeners.delete(name)
    },
    logger: { info() {} },
  }
  let dispose
  let socket
  try {
    apply(ctx, { database: ':memory:' })
    dispose = await effect
    assert.equal((await request(origin, '/workflow-studio/api/health')).status, 'ok')
    const capabilities = await request(origin, '/workflow-studio/api/capabilities')
    assert.equal(capabilities.dsh.available, true)
    assert.equal(capabilities.models, false)

    socket = new WebSocket(`${origin.replace('http:', 'ws:')}/workflow-studio/api/events`)
    const events = []
    socket.on('message', (data) => events.push(JSON.parse(String(data))))
    await new Promise((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', reject)
    })
    const created = await request(origin, '/workflow-studio/api/workflows', {
      method: 'POST',
      body: JSON.stringify({ definition }),
    })
    const run = await request(origin, `/workflow-studio/api/workflows/${created.id}/run`, {
      method: 'POST',
      body: '{}',
    })
    const deadline = Date.now() + 5000
    while (
      Date.now() < deadline &&
      !events.some(
        (event) => event.type === 'run.updated' && event.runId === run.id && event.payload?.state === 'SUCCESS',
      )
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.ok(
      events.some(
        (event) => event.type === 'run.updated' && event.runId === run.id && event.payload?.state === 'SUCCESS',
      ),
    )

    const eventDefinition = {
      ...definition,
      name: 'Host event trigger',
      nodes: definition.nodes.map((item) =>
        item.id === 'manual' ? { ...item, type: 'event-trigger', config: { event: 'orders/created' } } : item,
      ),
    }
    const eventWorkflow = await request(origin, '/workflow-studio/api/workflows', {
      method: 'POST',
      body: JSON.stringify({ definition: eventDefinition }),
    })
    await request(origin, `/workflow-studio/api/workflows/${eventWorkflow.id}/activation`, {
      method: 'POST',
      body: JSON.stringify({ enabled: true, expectedVersion: eventWorkflow.version }),
    })
    while (!listeners.has('orders/created')) await new Promise((resolve) => setTimeout(resolve, 10))
    listeners.get('orders/created')({ orderId: 17 })
    while (
      Date.now() < deadline + 5000 &&
      !events.some(
        (event) =>
          event.type === 'run.updated' &&
          event.payload?.workflowId === eventWorkflow.id &&
          event.payload?.state === 'SUCCESS',
      )
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.ok(
      events.some(
        (event) =>
          event.type === 'run.updated' &&
          event.payload?.workflowId === eventWorkflow.id &&
          event.payload?.state === 'SUCCESS',
      ),
    )
  } finally {
    if (socket) {
      socket.terminate()
    }
    if (dispose) await dispose()
    await new Promise((resolve) => server.close(resolve))
  }
  await assert.rejects(fetch(`${origin}/workflow-studio/api/health`))
})
