import { createServer, type IncomingHttpHeaders } from 'node:http'
import { once } from 'node:events'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Storage, WorkflowEngine } from '../src/index.js'
import * as security from '../src/security.js'
import { edge, node, workflow } from './helpers.js'

interface Request {
  method: string
  url: URL
  headers: IncomingHttpHeaders
  body: Buffer
}

const received: Request[] = []
let origin: string
let otherOrigin: string
let engine: WorkflowEngine
let storage: Storage

function server() {
  return createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const url = new URL(req.url!, 'http://' + req.headers.host)
    received.push({ method: req.method!, url, headers: req.headers, body: Buffer.concat(chunks) })
    if (url.pathname === '/shipping') {
      const parcel = JSON.parse(Buffer.concat(chunks).toString())
      const kilograms = Math.ceil(parcel.grams / 1000)
      const fee = 8 + Math.max(0, kilograms - 1) * (url.searchParams.get('speed') === 'express' ? 4 : 2)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ order: parcel.order, kilograms, fee }))
      return
    } else if (url.pathname === '/redirect') {
      res.writeHead(Number(url.searchParams.get('status')), { location: '/ok' })
    } else if (url.pathname === '/other') {
      res.writeHead(307, { location: otherOrigin + '/ok' })
    } else if (url.pathname === '/loop') {
      res.writeHead(302, { location: '/loop' })
    } else if (url.pathname === '/blocked') {
      res.writeHead(301, { location: 'http://localhost/' })
    } else if (url.pathname === '/error') {
      res.writeHead(422, { 'content-type': 'text/plain' })
      res.end('Invalid request')
      return
    } else {
      res.writeHead(200, { 'content-type': 'application/json;charset=utf-8' })
      res.end(JSON.stringify({ success: true }))
      return
    }
    res.end()
  })
}
const local = server()
const other = server()
async function listen(instance: typeof local) {
  instance.listen(0, '127.0.0.1')
  await once(instance, 'listening')
  const address = instance.address()
  if (!address || typeof address === 'string') throw Error('Expected a local HTTP port')
  return 'http://127.0.0.1:' + address.port
}

beforeAll(async () => {
  origin = await listen(local)
  otherOrigin = await listen(other)
  // Only the two ephemeral test ports are allowed locally. All other URLs,
  // including redirect destinations, use the real production checks.
  const check = security.assertSafeUrl
  vi.spyOn(security, 'assertSafeUrl').mockImplementation(async (value, options) => {
    const url = new URL(value)
    if (url.origin === origin || url.origin === otherOrigin) return url
    return check(value, options)
  })
})
afterAll(async () => {
  vi.restoreAllMocks()
  await Promise.all(
    [local, other].map(
      (instance) =>
        new Promise<void>((resolve) => {
          instance.close(() => resolve())
          instance.closeAllConnections()
        }),
    ),
  )
})
beforeEach(() => {
  received.length = 0
  storage = new Storage(':memory:', { masterKey: 'fake-http-test-master-key' })
  engine = new WorkflowEngine(storage)
})
afterEach(() => {
  engine.dispose()
  storage.close()
})

async function request(path: string, config: Record<string, unknown> = {}, input?: unknown) {
  const record = engine.saveWorkflow(
    workflow(
      [node('start', 'manual-trigger'), node('request', 'http', { url: origin + path, ...config })],
      [edge('a', 'start', 'request')],
    ),
  )
  return engine.runWorkflow(record.id, input)
}

describe('HTTP node with real HTTP servers', () => {
  it('calculates shipping fees from workflow inputs over real HTTP', async () => {
    const saved = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node('weights', 'map', { expression: 'item.units * item.grams' }),
          node('quote', 'http', {
            method: 'POST',
            url: origin + '/shipping',
            query: { speed: '{{input.length > 1 ? "express" : "standard"}}' },
            body: { order: '{{start[0].order}}', grams: '{{SUM(input)}}' },
          }),
          node('receipt', 'template', { template: '{{input.body.order}} · 运费 {{input.body.fee}} 元' }),
          node('end', 'end'),
        ],
        [
          edge('a', 'start', 'weights'),
          edge('b', 'weights', 'quote'),
          edge('c', 'quote', 'receipt'),
          edge('d', 'receipt', 'end'),
        ],
      ),
    )
    const run = await engine.runWorkflow(saved.id, [
      { order: 'SH-407', units: 3, grams: 800 },
      { order: 'SH-407', units: 2, grams: 360 },
    ])
    expect(run.state, run.error ?? undefined).toBe('SUCCESS')
    expect(received).toHaveLength(1)
    expect(received[0]?.method).toBe('POST')
    expect(JSON.parse(received[0]!.body.toString())).toEqual({ order: 'SH-407', grams: 3120 })
    expect(run.nodes.find((n) => n.nodeId === 'quote')).toMatchObject({
      state: 'SUCCESS',
      output: { status: 200, body: { order: 'SH-407', kilograms: 4, fee: 20 } },
    })
    expect(run.output).toBe('SH-407 · 运费 20 元')
  })

  it.each([
    [
      'basic',
      { username: 'alice', password: 'fake-password' },
      'authorization',
      'Basic ' + Buffer.from('alice:fake-password').toString('base64'),
    ],
    ['bearer', { token: 'fake-token' }, 'authorization', 'Bearer fake-token'],
    ['api-key', { apiKey: 'fake-key' }, 'x-api-key', 'fake-key'],
    ['cookie', { cookie: 'sid=fake-cookie' }, 'cookie', 'sid=fake-cookie'],
    ['oauth2', { accessToken: 'fake-access' }, 'authorization', 'Bearer fake-access'],
    ['custom', { value: 'fake-custom' }, 'x-custom', 'fake-custom'],
    ['auto', { apiKey: 'detected-key' }, 'x-api-key', 'detected-key'],
  ] as const)('attaches %s credentials without writing them to run history', async (auth, fields, key, value) => {
    const credential = storage.saveCredential({ name: 'test', type: 'custom', fields })
    const run = await request('/ok', {
      auth,
      credentialId: credential.id,
      ...(auth === 'custom' ? { authHeader: key } : {}),
    })
    expect(run.state).toBe('SUCCESS')
    expect(received).toHaveLength(1)
    expect(received[0]?.headers[key]).toBe(value)
    const stored = JSON.stringify([run, storage.listLogs(run.id)])
    expect(stored).not.toContain(value)
    for (const raw of Object.values(fields)) expect(stored).not.toContain(raw)
  })

  it('rejects missing credential fields before dispatch', async () => {
    const credential = storage.saveCredential({ name: 'test', type: 'basic-auth', fields: { username: 'alice' } })
    const run = await request('/ok', { credentialId: credential.id, auth: 'basic' })
    expect(run.state).toBe('FAILED')
    expect(run.error).toContain('password')
    expect(received).toHaveLength(0)
  })

  it('renders query, headers and typed JSON, then parses the JSON response', async () => {
    const run = await request(
      '/ok?old=keep',
      {
        method: 'POST',
        query: { filter: '{{input.filter}}' },
        headers: { 'x-test': '{{input.label}}' },
        bodyType: 'json',
        body: { items: '{{input.items}}', active: true },
      },
      { filter: '中文 & +', label: 'rendered-value', items: [2, 3] },
    )
    expect(run.state).toBe('SUCCESS')
    expect(run.nodes.at(-1)?.output).toMatchObject({ status: 200, ok: true, body: { success: true } })
    const seen = received[0]!
    expect(Object.fromEntries(seen.url.searchParams)).toEqual({ old: 'keep', filter: '中文 & +' })
    expect(seen.headers['x-test']).toBe('rendered-value')
    expect(seen.headers['content-type']).toContain('application/json')
    expect(JSON.parse(seen.body.toString())).toEqual({ items: [2, 3], active: true })
  })

  it('encodes URL forms using repeated keys and UTF-8', async () => {
    const run = await request('/ok', {
      method: 'POST',
      bodyType: 'form',
      body: { tag: ['中文 + &', 'blue'], count: 2 },
    })
    expect(run.state).toBe('SUCCESS')
    const seen = received[0]!
    expect(seen.headers['content-type']).toContain('application/x-www-form-urlencoded')
    const form = new URLSearchParams(seen.body.toString())
    expect(form.getAll('tag')).toEqual(['中文 + &', 'blue'])
    expect(form.get('count')).toBe('2')
  })

  it('sends multipart files, filename, MIME type and repeated fields with an automatic boundary', async () => {
    const bytes = Buffer.from([0, 1, 127, 254, 255])
    const run = await request('/ok', {
      method: 'POST',
      bodyType: 'multipart',
      headers: { 'content-type': 'multipart/form-data' },
      body: {
        tag: ['中文', 'red'],
        file: { filename: 'file.bin', type: 'application/x-binary', base64: bytes.toString('base64') },
      },
    })
    expect(run.state).toBe('SUCCESS')
    const seen = received[0]!
    const mime = seen.headers['content-type']!
    expect(mime).toMatch(/^multipart\/form-data; boundary=.+/)
    const form = await new Response(new Uint8Array(seen.body), { headers: { 'content-type': mime } }).formData()
    expect(form.getAll('tag')).toEqual(['中文', 'red'])
    const file = form.get('file') as File
    expect(file.name).toBe('file.bin')
    expect(file.type).toBe('application/x-binary')
    expect(Buffer.from(await file.arrayBuffer())).toEqual(bytes)
  })

  it.each([301, 302, 303, 307, 308])('applies %i redirect method and body rules', async (status) => {
    const run = await request('/redirect?status=' + status, {
      method: 'POST',
      bodyType: 'text',
      body: '中文 payload',
    })
    expect(run.state).toBe('SUCCESS')
    const preserves = status === 307 || status === 308
    expect(received.map((req) => req.method)).toEqual(['POST', preserves ? 'POST' : 'GET'])
    expect(received[1]?.body.toString()).toEqual(preserves ? '中文 payload' : '')
    expect(received[1]?.headers['content-type']).toEqual(preserves ? 'text/plain;charset=UTF-8' : undefined)
  })

  it('permits a clean cross-origin GET but stops forwarding credentials, headers and bodies', async () => {
    expect((await request('/other')).state).toBe('SUCCESS')
    expect(received[1]?.url.origin).toBe(otherOrigin)
    const { id } = storage.saveCredential({ name: 'test', type: 'bearer-token', fields: { token: 'fake-token' } })
    for (const config of [
      { credentialId: id },
      { headers: { 'x-private': 'test-data' } },
      { method: 'POST', bodyType: 'json', body: { id: 42 } },
    ]) {
      received.length = 0
      const run = await request('/other', config)
      expect(run.state).toBe('FAILED')
      expect(received.map((req) => req.url.origin)).toEqual([origin])
    }
  })

  it('limits redirect loops and checks each destination before following it', async () => {
    expect((await request('/loop')).error).toContain('Too many HTTP redirects')
    expect(received).toHaveLength(6)
    received.length = 0
    expect((await request('/blocked')).error).toContain('local address blocked')
    expect(received).toHaveLength(1)
  })

  it('respects the explicit failOnStatus choice', async () => {
    expect((await request('/error', { failOnStatus: true })).error).toContain('HTTP 422: Invalid request')
    const run = await request('/error', { failOnStatus: false })
    expect(run.state).toBe('SUCCESS')
    expect(run.nodes.at(-1)?.output).toMatchObject({ status: 422, ok: false, body: 'Invalid request' })
  })
})
