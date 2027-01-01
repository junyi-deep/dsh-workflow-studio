import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { createDesktopBrowser } from '../dsh/desktop-browser.js'
import { recordingTools } from '../dsh/recording-tool.js'

test('browser operations stay on the active agent and cannot overlap or survive stop', async () => {
  const agent = { session: { id: 'recording' } }
  const other = { session: { id: 'other' } }
  const sessions = new Map([['recording', { runId: 'guest' }]])
  const reply = Promise.withResolvers()
  const registry = recordingTools(sessions, async ({ runId, input }) => {
    assert.equal(runId, 'guest')
    assert.deepEqual(input, { operation: 'open-and-read', url: 'https://github.com/trending?since=weekly' })
    return reply.promise
  })
  const tool = registry.get('recording_browser', agent)
  assert.deepEqual(registry.getAll(other), [])
  assert.equal(registry.get(tool.name, other), undefined)
  const args = { url: 'https://github.com/trending?since=weekly' }
  await assert.rejects(tool.execute(args, { agent: other }), /当前录制/)
  for (const url of [
    'file:///tmp',
    'http://localhost',
    'https://127.0.0.1/',
    'https://example.org/?token=value',
    'https://user@example.org/',
    'https://example.org/#access_token=private',
    'https://example.org/?%74oken=private',
    'https://example.org/?session=private',
    'https://example.org:8991/',
    'https://example.local/',
  ])
    await assert.rejects(tool.execute({ url }, { agent }), /HTTPS/)
  const first = tool.execute(args, { agent })
  await assert.rejects(tool.execute(args, { agent }), /依次/)
  reply.resolve({ text: 'page' })
  assert.equal(await first, 'page')
  sessions.clear()
  await assert.rejects(tool.execute(args, { agent }), /当前录制/)
})

test('only structured actions are forwarded; cancellation and uncertain side effects prevent repeats', async () => {
  const agent = { session: { id: 'active' } }
  const sent = []
  const registry = recordingTools(new Map([['active', { runId: 'guest' }]]), async ({ input }) => {
    sent.push(input)
    return { text: 'result', uncertain: input.operation === 'click' }
  })
  const tool = registry.get('recording_browser', agent)
  const call = (args, signal) => tool.execute(args, { agent, signal })
  await assert.rejects(call({ action: 'evaluate' }))
  await assert.rejects(call({ action: 'fill', target: 'name' }))
  await assert.rejects(call({ action: 'check', target: 'check', value: 'no' }))
  await assert.rejects(call({ action: 'observe' }, AbortSignal.abort()))
  assert.equal(sent.length, 0)
  for (const action of ['observe', 'fill', 'select', 'check', 'extract', 'click']) {
    const args = { action, target: 'sample', value: 'true', script: 'ignored' }
    await call(args)
    assert.equal(sent.at(-1).operation, action)
    assert.ok(!('script' in sent.at(-1)))
  }
  await assert.rejects(call({ action: 'click', target: 'sample' }), /不确定/)
  await assert.rejects(call({ action: 'open', url: 'https://example.org/' }), /不确定/)
  assert.equal(await call({ action: 'observe' }), 'result')
  assert.equal(sent.length, 7)
})

test(
  'a recording binds one socket per session, scopes calls and unregisters on close',
  { timeout: 12000 },
  async (t) => {
    let registry
    let disposed = 0
    const desktop = createDesktopBrowser({
      get(name) {
        assert.equal(name, 'tools')
        return {
          include(tools) {
            registry = tools
            return () => {
              disposed++
            }
          },
        }
      },
    })
    const server = createServer()
    server.on('upgrade', desktop.upgrade)
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
    const origin = 'http://127.0.0.1:' + server.address().port
    const url = origin.replace('http:', 'ws:')
    const clients = []
    const agent = { session: { id: 'recording-agent' } }
    async function open(id, duplicate = false) {
      const client = new WebSocket(url, { origin })
      clients.push(client)
      const [hello] = await once(client, 'message')
      assert.ok(desktop.available(JSON.parse(String(hello)).ticket))
      const ready = once(client, duplicate ? 'close' : 'message')
      client.send(JSON.stringify({ recordingSession: id }))
      const [response] = await ready
      if (duplicate) assert.equal(response, 1008)
      else assert.equal(JSON.parse(String(response)).recordingReady, true)
      assert.ok(!desktop.available(JSON.parse(String(hello)).ticket))
      return client
    }
    t.after(async () => {
      for (const client of clients) client.terminate()
      desktop.close()
      await new Promise((ok) => server.close(ok))
      assert.equal(disposed, 1)
    })
    const one = await open(agent.session.id)
    await open(agent.session.id, true)
    const other = await open('other-agent')
    const messages = []
    other.on('message', (message) => messages.push(message))
    const tool = registry.get('recording_browser', agent)
    const request = once(one, 'message')
    const call = tool.execute({ action: 'observe' }, { agent })
    const [line] = await request
    const command = JSON.parse(String(line))
    assert.equal(command.input.operation, 'observe')
    one.send(JSON.stringify({ id: command.id, result: { text: 'page one' } }))
    assert.equal(await call, 'page one')
    assert.equal(messages.length, 0)
    const controller = new AbortController()
    const closed = once(one, 'close')
    const received = once(one, 'message')
    const operation = tool.execute({ action: 'click', target: 'test' }, { agent, signal: controller.signal })
    await received
    controller.abort()
    await assert.rejects(operation, /abort|取消/i)
    await closed
    await new Promise((resolve) => setImmediate(resolve))
    await assert.rejects(tool.execute({ action: 'observe' }, { agent }), /当前录制/)
    await open(agent.session.id)
    assert.equal(registry.getAll(agent).length, 1)
  },
)
