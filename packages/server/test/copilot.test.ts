import { describe, expect, it } from 'vitest'
import { csrf, definition, makeServices, run, withApp } from './helpers.js'


describe('DSH Copilot and optional adapters', () => {
  it('returns explicit 503 responses when DSH and browser are not injected', async () => {
    await withApp(makeServices(), async (app) => {
      const generate = await app.inject({ method: 'POST', url: '/api/copilot/generate', headers: csrf, payload: { prompt: 'make a workflow' } })
      expect(generate.statusCode).toBe(503)
      expect(generate.json().error.code).toBe('SERVICE_UNAVAILABLE')

      const modify = await app.inject({ method: 'POST', url: '/api/copilot/modify', headers: csrf, payload: { prompt: 'rename', workflow: {} } })
      expect(modify.statusCode).toBe(400)

      expect((await app.inject({ method: 'GET', url: '/api/dsh/models' })).statusCode).toBe(503)
      expect((await app.inject({ method: 'GET', url: '/api/dsh/browser/status' })).statusCode).toBe(503)
      expect((await app.inject({ method: 'POST', url: '/api/browser/recorder/start', headers: csrf, payload: {} })).statusCode).toBe(503)
    })
  })

  it('validates generated definitions and never fabricates local AI output', async () => {
    const services = makeServices()
    services.dsh = {
      listModels: () => [], listSkills: () => [], listAgents: () => [],
      copilot: { generate: () => ({ definition: definition('Generated') }), modify: () => definition('unused') },
    }
    await withApp(services, async (app) => {
      const response = await app.inject({ method: 'POST', url: '/api/copilot/generate', headers: csrf, payload: { prompt: 'generate' } })
      expect(response.statusCode).toBe(200)
      expect(response.json().definition.name).toBe('Generated')
      expect(response.json().diff.length).toBeGreaterThan(0)
      expect(response.json().confirmToken).toHaveLength(43)
    })

    services.dsh.copilot!.generate = () => ({ definition: { name: 'invalid' } })
    await withApp(services, async (app) => {
      const response = await app.inject({ method: 'POST', url: '/api/copilot/generate', headers: csrf, payload: { prompt: 'generate' } })
      expect(response.statusCode).toBe(502)
      expect(response.json().error.code).toBe('INVALID_ADAPTER_RESPONSE')
    })
  })

  it('validates JSON Patch, produces a diff and requires single-use confirmation', async () => {
    const services = makeServices()
    services.dsh = {
      listModels: () => [], listSkills: () => [], listAgents: () => [],
      copilot: {
        generate: () => definition(),
        modify: () => [{ op: 'replace', path: '/name', value: 'Modified' }],
      },
    }
    await withApp(services, async (app) => {
      const response = await app.inject({
        method: 'POST', url: '/api/copilot/modify', headers: csrf,
        payload: { prompt: 'rename', workflow: definition() },
      })
      expect(response.statusCode).toBe(200)
      expect(response.json().definition.name).toBe('Modified')
      expect(response.json().diff).toContainEqual({ op: 'replace', path: '/name', value: 'Modified' })
      const confirmToken = response.json().confirmToken as string

      const applied = await app.inject({ method: 'POST', url: '/api/copilot/apply', headers: csrf, payload: { confirmToken } })
      expect(applied.statusCode).toBe(200)
      expect(applied.json().definition.name).toBe('Modified')

      const replayed = await app.inject({ method: 'POST', url: '/api/copilot/apply', headers: csrf, payload: { confirmToken } })
      expect(replayed.statusCode).toBe(409)
      expect(replayed.json().error.code).toBe('CONFIRMATION_EXPIRED')
    })
  })

  it('validates workflow explanations and execution diagnosis from the real adapter boundary', async () => {
    const services = makeServices()
    services.dsh = {
      listModels: () => [], listSkills: () => [], listAgents: () => [],
      copilot: {
        generate: () => definition(), modify: () => definition(),
        explain: () => ({ explanation: '该工作流从手动节点开始。', suggestions: ['补充失败分支'] }),
        debug: () => ({ explanation: '失败发生在 HTTP 节点。', suggestions: ['检查目标服务状态'] }),
      },
    }
    await withApp(services, async (app) => {
      const explained = await app.inject({ method: 'POST', url: '/api/copilot/explain', headers: csrf, payload: { workflow: definition() } })
      expect(explained.statusCode).toBe(200)
      expect(explained.json()).toEqual({ explanation: '该工作流从手动节点开始。', suggestions: ['补充失败分支'] })

      const diagnosed = await app.inject({ method: 'POST', url: '/api/copilot/debug', headers: csrf, payload: { workflow: definition(), run: run(), logs: [], nodeId: 'start' } })
      expect(diagnosed.statusCode).toBe(200)
      expect(diagnosed.json().suggestions).toEqual(['检查目标服务状态'])

      services.dsh!.copilot!.debug = () => ({ explanation: '', suggestions: [] })
      const invalid = await app.inject({ method: 'POST', url: '/api/copilot/debug', headers: csrf, payload: { workflow: definition(), run: run(), logs: [] } })
      expect(invalid.statusCode).toBe(502)
    })
  })

  it('maps a disconnected injected DSH adapter to 503', async () => {
    const services = makeServices()
    services.dsh = {
      listModels: () => { throw new Error('dsh socket secret') }, listSkills: () => [], listAgents: () => [],
      copilot: { generate: () => { throw new Error('dsh offline') }, modify: () => [] },
    }
    await withApp(services, async (app) => {
      const generated = await app.inject({ method: 'POST', url: '/api/copilot/generate', headers: csrf, payload: { prompt: 'generate' } })
      expect(generated.statusCode).toBe(503)
      expect(generated.body).not.toContain('dsh offline')
      const models = await app.inject({ method: 'GET', url: '/api/dsh/models' })
      expect(models.statusCode).toBe(503)
      expect(models.body).not.toContain('dsh socket secret')
    })
  })

  it('rejects malformed adapter patches instead of claiming AI success', async () => {
    const services = makeServices()
    services.dsh = {
      listModels: () => [], listSkills: () => [], listAgents: () => [],
      copilot: { generate: () => ({}), modify: () => [{ op: 'replace', path: '/missing/value', value: 1 }] },
    }
    await withApp(services, async (app) => {
      const response = await app.inject({
        method: 'POST', url: '/api/copilot/modify', headers: csrf,
        payload: { prompt: 'broken patch', workflow: definition() },
      })
      expect(response.statusCode).toBe(502)
      expect(response.json().error.code).toBe('INVALID_ADAPTER_RESPONSE')
    })
  })
})
