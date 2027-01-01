import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { WebSocket } from 'ws'
import { once } from 'node:events'
import { apply } from '../dsh/index.js'

const definition = JSON.parse(
  await readFile(new URL('../examples/04-parallel-join.json', import.meta.url), 'utf8'),
)

async function request(origin, path, init = {}) {
  const response = await fetch(`${origin}${path}`, {
    ...init,
    headers: {
      'x-studio-csrf': '1',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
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

    await verifyDesktopBrowser(origin, events)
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

async function verifyDesktopBrowser(origin, events) {
  const url = origin.replace('http:', 'ws:') + '/workflow-studio/api/events?desktop=browser'
  const post = (path, body) =>
    request(origin, '/workflow-studio/api/' + path, { method: 'POST', body: JSON.stringify(body) })
  const connect = async (problem) => {
    const client = new WebSocket(url, { origin })
    const [hello] = await once(client, 'message')
    const messages = []
    client.on('message', (data) => {
      const message = JSON.parse(String(data))
      if (!message.input) return
      messages.push(message.input)
      if(problem){
        client.send(JSON.stringify({id:message.id,error:'PRIVATE_GUEST_ERROR',code:problem}))
        return
      }
      client.send(
        JSON.stringify({
          id: message.id,
          result: { pageId: 'guest', url: 'https://studio.test/', text: 'active' },
        }),
      )
    })
    return { client, ticket: JSON.parse(String(hello)).ticket, messages }
  }
  const first = await connect()
  const other = await connect()
  try {
    const replay = {
      desktopTicket: first.ticket,
      steps: [{ operation: 'navigate', url: 'https://studio.test/' }, { operation: 'extract-text' }],
    }
    assert.equal((await post('browser/recorder/replay', replay)).stepsExecuted, 2)
    assert.equal(other.messages.length, 0)
    assert.equal(first.messages.length, 2)
    await assert.rejects(post('browser/recorder/replay', replay), /DESKTOP_DISCONNECTED/)
    for(const [code,hint] of [['PAGE_HTTP_429','HTTP 429'],['RECORDED_ROUTE_TIMEOUT','上一步操作'],['RECORDED_TARGET_AMBIGUOUS','多个目标'],['UNKNOWN','请检查定位器']]){
      const rejected=await connect(code)
      try{
        await assert.rejects(post('browser/recorder/replay',{...replay,desktopTicket:rejected.ticket}),error=>{
          assert.ok(error.message.includes(hint),error.message)
          assert.doesNotMatch(error.message,/PRIVATE_GUEST_ERROR/)
          return true
        })
      }finally{rejected.client.terminate()}
    }
    const workflow = await post('workflows', {
      definition: {
        ...definition,
        name: 'Desktop execution test',
        nodes: [
          definition.nodes[0],
          { ...definition.nodes[1], type: 'browser-navigate', config: { url: 'https://studio.test/' } },
          definition.nodes.at(-1),
        ],
        edges: [definition.edges[0], { id: 'finish', source: 'parallel', target: 'end' }],
      },
    })
    const path = 'workflows/' + workflow.id + '/run'
    const launch = { desktopTicket: other.ticket, confirmRisk: true }
    await assert.rejects(post(path, { ...launch, confirmRisk: false }), /RISK_CONFIRMATION_REQUIRED/)
    const closed = once(other.client, 'close')
    const run = await post(path, launch)
    await closed
    const completed = await request(origin, '/workflow-studio/api/runs/' + run.id)
    assert.equal(completed.state, 'SUCCESS')
    assert.equal(other.messages.length, 1)
    assert.equal(other.messages[0].operation, 'navigate')
    assert.equal(JSON.stringify([completed, events]).includes(other.ticket), false)
    await assert.rejects(post(path, launch), /DESKTOP_DISCONNECTED/)
  } finally {
    first.client.terminate()
    other.client.terminate()
  }
}
