import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import WebSocket from 'ws'
import { describe, expect, it, vi } from 'vitest'
import type { ExecutionEvent } from '@dsh-workflow/shared'
import { createStudioServer } from '../src/index.js'
import { csrf, definition, makeServices, run, withApp } from './helpers.js'

function nextMessage(socket: WebSocket): Promise<WebSocket.RawData> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      socket.off('message', onMessage)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const onMessage = (data: WebSocket.RawData): void => {
      cleanup()
      resolve(data)
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error('WebSocket closed before message'))
    }
    socket.once('message', onMessage)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}

describe('transport, WebSocket and optional browser routes', () => {
  it('enforces the configured JSON body limit', async () => {
    await withApp(
      makeServices(),
      async (app) => {
        const response = await app.inject({
          method: 'POST',
          url: '/api/workflows',
          headers: csrf,
          payload: { definition: { ...definition(), description: 'x'.repeat(2000) } },
        })
        expect(response.statusCode).toBe(413)
        expect(response.json().error.code).toBe('PAYLOAD_TOO_LARGE')
      },
      { bodyLimit: 1024 },
    )
  })

  it('streams execution events and closes subscriptions gracefully', async () => {
    const services = makeServices()
    let publish: ((event: ExecutionEvent) => void) | undefined
    const unsubscribe = vi.fn()
    services.events = {
      subscribe: (listener) => {
        publish = listener
        return unsubscribe
      },
    }
    const app = createStudioServer(services)
    await app.listen({ host: '127.0.0.1', port: 0 })
    const { port } = app.server.address() as AddressInfo
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/events`)
    try {
      const ready = await nextMessage(socket)
      expect(JSON.parse(String(ready)).type).toBe('ready')
      const pendingMessage = nextMessage(socket)
      publish!({
        type: 'run.updated',
        runId: 'run-1',
        payload: { state: 'RUNNING' },
        timestamp: new Date().toISOString(),
      })
      const event = await pendingMessage
      expect(JSON.parse(String(event))).toMatchObject({ type: 'run.updated', runId: 'run-1' })
    } finally {
      const closed = socket.readyState === WebSocket.CLOSED ? undefined : once(socket, 'close')
      socket.close()
      await closed
      await app.close()
    }
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('wires browser recorder methods and maps adapter failures to 503', async () => {
    const services = makeServices()
    services.browser = {
      status: () => ({ available: true }),
      start: (input) => ({ sessionId: 'session-1', ...input }),
      stop: () => ({ stopped: true }),
      steps: () => [],
      generate: () => ({ definition: 'generated-by-adapter' }),
      replay: () => ({ id: 'replay-1' }),
    }
    await withApp(services, async (app) => {
      expect((await app.inject({ method: 'GET', url: '/api/dsh/browser/status' })).json().available).toBe(true)
      expect(
        (await app.inject({ method: 'POST', url: '/api/browser/recorder/start', headers: csrf, payload: {} })).json()
          .sessionId,
      ).toBe('session-1')
      const cdpEndpoint = 'http://127.0.0.1:9222'
      const attached = await app.inject({
        method: 'POST',
        url: '/api/browser/recorder/start',
        headers: csrf,
        payload: { url: '  ', cdpEndpoint },
      })
      expect(attached.json()).toEqual({ sessionId: 'session-1', cdpEndpoint })
      expect(
        (await app.inject({ method: 'GET', url: '/api/browser/recorder/steps?sessionId=session-1' })).json(),
      ).toEqual([])
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/browser/recorder/generate',
            headers: csrf,
            payload: { sessionId: 'session-1' },
          })
        ).statusCode,
      ).toBe(200)
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/browser/recorder/stop',
            headers: csrf,
            payload: { sessionId: 'session-1' },
          })
        ).statusCode,
      ).toBe(200)
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/browser/recorder/replay',
            headers: csrf,
            payload: { sessionId: 'session-1' },
          })
        ).statusCode,
      ).toBe(202)
    })

    services.browser.status = () => {
      throw new Error('browser disconnected')
    }
    await withApp(services, async (app) => {
      const response = await app.inject({ method: 'GET', url: '/api/dsh/browser/status' })
      expect(response.statusCode).toBe(503)
      expect(response.body).not.toContain('browser disconnected')
    })
  })

  it('wires schedules and DSH discovery without local fabrication', async () => {
    const services = makeServices()
    services.dsh = { listModels: () => [{ id: 'model' }], listSkills: () => ['skill'], listAgents: () => ['agent'] }
    await withApp(services, async (app) => {
      expect((await app.inject({ method: 'GET', url: '/api/dsh/models' })).json()).toEqual([{ id: 'model' }])
      expect((await app.inject({ method: 'GET', url: '/api/dsh/skills' })).json()).toEqual(['skill'])
      expect((await app.inject({ method: 'GET', url: '/api/dsh/agents' })).json()).toEqual(['agent'])
      const created = await app.inject({
        method: 'POST',
        url: '/api/schedules',
        headers: csrf,
        payload: { workflowId: run().workflowId, cron: '0 * * * *' },
      })
      expect(created.statusCode).toBe(201)
      expect(created.json()).toMatchObject({ cron: '0 * * * *', enabled: true, timezone: 'Asia/Shanghai' })
      expect(
        (await app.inject({ method: 'DELETE', url: `/api/schedules/${created.json().id}`, headers: csrf })).statusCode,
      ).toBe(204)
    })
  })
})

describe('authenticated WebSocket and real HTTP cancellations', () => {
  it('authenticates browser websocket clients using the studio protocol without URL tokens', async () => {
    const token = 'test-only-fixture'
    const app = createStudioServer(makeServices(), { authToken: token })
    await app.listen({ host: '127.0.0.1', port: 0 })
    const { port } = app.server.address() as AddressInfo
    const socket = new WebSocket('ws://127.0.0.1:' + port + '/api/events', [
      'studio',
      'bearer.' + Buffer.from(token).toString('base64url'),
    ])
    try {
      expect(JSON.parse(String(await nextMessage(socket))).type).toBe('ready')
      expect(socket.protocol).toBe('studio')
    } finally {
      socket.terminate()
      await app.close()
    }
  })

  it('allows complete request bodies and propagates client disconnects while awaiting a model', async () => {
    const services = makeServices()
    let started!: () => void
    const waiting = new Promise<void>((resolve) => {
      started = resolve
    })
    let disconnect!: () => void
    const cancelled = new Promise<void>((resolve) => {
      disconnect = resolve
    })
    services.dsh = {
      listModels: () => [],
      listSkills: () => [],
      listAgents: () => [],
      copilot: {
        modify: () => definition(),
        generate: async ({ signal, prompt }) => {
          if (prompt === 'success') {
            await new Promise((resolve) => setTimeout(resolve, 20))
            signal!.throwIfAborted()
            return definition()
          }
          started()
          await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }))
          disconnect()
          signal!.throwIfAborted()
        },
      },
    }
    const app = createStudioServer(services)
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    const request = (prompt: string, signal?: AbortSignal) =>
      fetch(origin + '/api/copilot/generate', {
        method: 'POST',
        headers: { ...csrf, 'content-type': 'application/json' },
        body: JSON.stringify({ prompt }),
        signal,
      })
    try {
      const accepted = await request('success')
      expect(accepted.status).toBe(200)
      await accepted.text()
      const controller = new AbortController()
      const running = request('disconnect', controller.signal)
      await waiting
      controller.abort()
      await expect(running).rejects.toMatchObject({ name: 'AbortError' })
      await cancelled
    } finally {
      await app.close()
    }
  })
})
