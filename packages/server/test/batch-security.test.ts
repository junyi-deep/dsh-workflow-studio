import { describe, expect, it, vi } from 'vitest'
import { StudioError, createStudioServer } from '../src/index.js'
import { credential, csrf, definition, makeServices, run, withApp, workflowId } from './helpers.js'

describe('batch execution and security', () => {
  it('caps batch concurrency and records independent failures', async () => {
    const services = makeServices()
    let active = 0
    let maxActive = 0
    const ids = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
    ]
    services.workflows.run = vi.fn(async (id: string) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active -= 1
      if (id === ids[2]) throw new Error('do not expose this secret')
      return { ...run(), id, workflowId: id }
    })

    await withApp(services, async (app) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/runs/batch',
        headers: csrf,
        payload: { items: ids.map((workflowId) => ({ workflowId })), concurrency: 2 },
      })
      expect(response.statusCode).toBe(200)
      expect(maxActive).toBe(2)
      expect(response.json().items).toHaveLength(4)
      expect(response.json().summary).toEqual({ total: 4, accepted: 3, failed: 1 })
      expect(response.json().items[2]).toMatchObject({ status: 'failed', error: { code: 'INTERNAL_ERROR' } })
      expect(response.body).not.toContain('do not expose this secret')
    })
  })

  it('rejects invalid batch input before starting any runs', async () => {
    const services = makeServices()
    const start = vi.spyOn(services.workflows, 'run')
    await withApp(services, async (app) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/runs/batch',
        headers: csrf,
        payload: { items: [{ workflowId: 'bad' }], concurrency: 21 },
      })
      expect(response.statusCode).toBe(400)
      expect(start).not.toHaveBeenCalled()
    })
  })

  it('requires CSRF and loopback Host and Origin by default', async () => {
    await withApp(makeServices(), async (app) => {
      const missingCsrf = await app.inject({ method: 'POST', url: '/api/workflows', payload: { definition: {} } })
      expect(missingCsrf.statusCode).toBe(403)
      expect(missingCsrf.json().error.code).toBe('CSRF_REQUIRED')

      const badOrigin = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        headers: { ...csrf, origin: 'https://evil.example' },
        payload: {},
      })
      expect(badOrigin.statusCode).toBe(403)
      expect(badOrigin.json().error.code).toBe('ORIGIN_FORBIDDEN')

      const badHost = await app.inject({ method: 'GET', url: '/api/stats', headers: { host: 'evil.example' } })
      expect(badHost.statusCode).toBe(403)
      expect(badHost.json().error.code).toBe('HOST_FORBIDDEN')

      const vite = await app.inject({ method: 'GET', url: '/api/stats', headers: { origin: 'http://localhost:5173' } })
      expect(vite.statusCode).toBe(200)
    })
  })

  it('enforces optional Bearer authorization', async () => {
    await withApp(
      makeServices(),
      async (app) => {
        expect((await app.inject({ method: 'GET', url: '/api/stats' })).statusCode).toBe(401)
        expect(
          (await app.inject({ method: 'GET', url: '/api/stats', headers: { authorization: 'Bearer correct' } }))
            .statusCode,
        ).toBe(200)
      },
      { authToken: 'correct' },
    )
  })

  it('redacts service details and hides unknown error messages', async () => {
    const services = makeServices()
    services.stats = () => {
      throw new StudioError(500, 'SAFE_FAILURE', 'Safe failure', {
        apiKey: 'super-secret',
        nested: { password: 'also-secret' },
        safe: 'visible',
      })
    }
    await withApp(services, async (app) => {
      const response = await app.inject({ method: 'GET', url: '/api/stats' })
      expect(response.statusCode).toBe(500)
      expect(response.body).toContain('visible')
      expect(response.body).toContain('[redacted]')
      expect(response.body).not.toContain('super-secret')
      expect(response.body).not.toContain('also-secret')
    })

    services.stats = () => {
      throw new Error('private-token-value')
    }
    await withApp(services, async (app) => {
      const response = await app.inject({ method: 'GET', url: '/api/stats' })
      expect(response.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } })
      expect(response.body).not.toContain('private-token-value')
    })
  })

  it('strips credential secret values and unknown fields from responses', async () => {
    const services = makeServices()
    services.credentials.create = () =>
      ({ ...credential(), apiKey: 'credential-secret', fields: ['apiKey'] }) as ReturnType<typeof credential>
    await withApp(services, async (app) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/credentials',
        headers: csrf,
        payload: { name: 'test', type: 'api-key', fields: { apiKey: 'credential-secret' } },
      })
      expect(response.statusCode).toBe(201)
      expect(response.json().fields).toEqual(['apiKey'])
      expect(response.body).not.toContain('credential-secret')
    })
  })

  it('requires explicit configuration for remote binding', () => {
    expect(() => createStudioServer(makeServices(), { host: '0.0.0.0' })).toThrow('allowRemote')
    expect(() => createStudioServer(makeServices(), { allowRemote: true })).toThrow('authToken')
  })
})
