import { describe, expect, it, vi } from 'vitest'
import { batchRunInputSchema } from '@dsh-workflow/shared'
import { createStudioServer } from '../src/index.js'
import { csrf, definition, makeServices, run, runId, withApp } from './helpers.js'


describe('REST API contracts', () => {
  it('returns health and propagates a safe request ID', async () => {
    await withApp(makeServices(), async (app) => {
      const response = await app.inject({ method: 'GET', url: '/api/health', headers: { 'x-request-id': 'test-request-1' } })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toMatchObject({ status: 'ok' })
      expect(response.headers['x-request-id']).toBe('test-request-1')
    })
  })

  it('returns shared-schema validation errors for invalid input', async () => {
    await withApp(makeServices(), async (app) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        headers: { ...csrf, 'x-request-id': 'invalid-input' },
        payload: { definition: { name: '', nodes: [] } },
      })
      expect(response.statusCode).toBe(400)
      expect(response.headers['x-request-id']).toBe('invalid-input')
      expect(response.json().error.code).toBe('VALIDATION_ERROR')
      expect(response.json().error.details.issues.length).toBeGreaterThan(0)
    })
  })

  it('supports workflow CRUD, versions, validation, run and restore', async () => {
    await withApp(makeServices(), async (app) => {
      const created = await app.inject({ method: 'POST', url: '/api/workflows', headers: csrf, payload: { definition: definition() } })
      expect(created.statusCode).toBe(201)
      const workflow = created.json()
      const id = workflow.id as string

      const fetched = await app.inject({ method: 'GET', url: `/api/workflows/${id}` })
      expect(fetched.statusCode).toBe(200)
      expect(fetched.json().definition.name).toBe('Example')

      const changed = { ...definition(), favorite: true }
      const updated = await app.inject({ method: 'PATCH', url: `/api/workflows/${id}`, headers: csrf, payload: { definition: changed, expectedVersion: 1 } })
      expect(updated.statusCode).toBe(200)
      expect(updated.json()).toMatchObject({ version: 2, definition: { favorite: true } })

      expect((await app.inject({ method: 'GET', url: `/api/workflows/${id}/versions` })).json()).toHaveLength(1)
      expect((await app.inject({ method: 'POST', url: `/api/workflows/${id}/validate`, headers: csrf })).json()).toMatchObject({ valid: true })
      expect((await app.inject({ method: 'POST', url: `/api/workflows/${id}/run`, headers: csrf, payload: { input: { value: 1 } } })).statusCode).toBe(202)
      expect((await app.inject({ method: 'POST', url: `/api/workflows/${id}/versions/1/restore`, headers: csrf })).json().version).toBe(1)

      expect((await app.inject({ method: 'DELETE', url: `/api/workflows/${id}`, headers: csrf })).statusCode).toBe(204)
      expect((await app.inject({ method: 'GET', url: `/api/workflows/${id}` })).statusCode).toBe(404)
    })
  })

  it('normalizes workflow search, tag, favorite, sorting and pagination filters', async () => {
    const services = makeServices()
    const list = vi.spyOn(services.workflows, 'list')
    await withApp(services, async (app) => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/workflows?search=foo&tags=one,two&category=test&favorite=true&sort=name&order=asc&page=2&pageSize=5',
      })
      expect(response.statusCode).toBe(200)
      expect(list).toHaveBeenCalledWith({
        search: 'foo', tags: ['one', 'two'], category: 'test', favorite: true,
        sort: 'name', order: 'asc', page: 2, pageSize: 5,
      })
    })
  })

  it('exposes run listing, details, logs and independent controls', async () => {
    await withApp(makeServices(), async (app) => {
      expect((await app.inject({ method: 'GET', url: '/api/runs?state=QUEUED&page=1&pageSize=10' })).statusCode).toBe(200)
      expect((await app.inject({ method: 'GET', url: `/api/runs/${run().id}` })).json().id).toBe(run().id)
      expect((await app.inject({ method: 'GET', url: `/api/runs/${run().id}/logs?limit=10` })).json()).toEqual([])
      for (const action of ['cancel', 'pause', 'resume'] as const) {
        expect((await app.inject({ method: 'POST', url: `/api/runs/${run().id}/${action}`, headers: csrf })).statusCode).toBe(200)
      }
      expect((await app.inject({ method: 'POST', url: `/api/runs/${run().id}/retry`, headers: csrf })).statusCode).toBe(202)
    })
  })

  it('uses the shared batch schema for limits', () => {
    expect(batchRunInputSchema.safeParse({ items: [{ workflowId: 'invalid' }], concurrency: 21 }).success).toBe(false)
  })
})
