import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'
import { createStandaloneServices } from '../src/index.js'
import { csrf, withApp } from './helpers.js'

const url = '/api/settings/code'
const node = {
  type: 'code-javascript',
  name: 'code',
  id: 'code',
  position: { x: 100, y: 0 },
  config: { code: 'return typeof process' },
}
const workflow = workflowDefinitionSchema.parse({
  name: 'mode switch',
  nodes: [{ id: 'start', type: 'manual-trigger', name: 'start', position: { x: 0, y: 0 } }, node],
  edges: [{ id: 'link', source: 'start', target: 'code' }],
})

describe('execution mode settings', () => {
  beforeEach(() => {
    vi.stubEnv('DSH_WORKFLOW_SANDBOX', '')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('requires local confirmation and keeps unconfirmed, remote and invalid requests from changing mode', async () => {
    const { services } = createStandaloneServices()
    await withApp(services, async (app) => {
      const patch = {
        method: 'PATCH' as const,
        url,
        headers: csrf,
        payload: { mode: 'native', confirmNative: true },
      }
      expect((await app.inject({ ...patch, headers: {} })).statusCode).toBe(403)
      expect((await app.inject({ ...patch, remoteAddress: '192.0.2.1' })).statusCode).toBe(403)
      expect((await app.inject({ ...patch, headers: { ...csrf, 'x-studio-remote': '1' } })).statusCode).toBe(403)
      expect(
        (await app.inject({ ...patch, headers: { ...csrf, 'sec-fetch-site': 'cross-site' } })).statusCode,
      ).toBe(403)
      expect((await app.inject({ ...patch, payload: { mode: 'native' } })).statusCode).toBe(409)
      expect((await app.inject({ ...patch, payload: { mode: 'unknown' } })).statusCode).toBe(400)
      expect((await services.capabilities()).codeSettings).toEqual({ mode: 'wasm' })
    })
  })

  it('updates the running engine, node tests and catalog, and persists across service restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-mode-'))
    const database = join(dir, 'test.sqlite')
    try {
      const { services, engine } = createStandaloneServices({ database })
      const saved = engine.saveWorkflow(workflow)
      await withApp(services, async (app) => {
        async function set(mode: string) {
          const result = await app.inject({
            method: 'PATCH',
            url,
            headers: csrf,
            payload: { mode, confirmNative: mode === 'native' },
          })
          expect(result.statusCode).toBe(200)
          expect(result.json()).toEqual({ mode })
          const nodes = (await services.nodes()).filter((n) => n.type.startsWith('code-'))
          expect(nodes.map((n) => n.available)).toEqual(Array(3).fill(mode !== 'off'))
        }
        const test = () =>
          app.inject({
            method: 'POST',
            url: '/api/nodes/test',
            headers: csrf,
            payload: { node, confirmRisk: true },
          })
        await set('off')
        expect((await test()).statusCode).toBe(400)
        await set('docker')
        await set('native')
        expect((await test()).json()).toMatchObject({ state: 'SUCCESS', output: 'object' })
        expect((await engine.runWorkflow(saved.id, {})).output).toBe('object')
        await set('wasm')
        expect((await engine.runWorkflow(saved.id, {})).output).toBe('undefined')
        await set('native')
      })
      const restored = createStandaloneServices({ database })
      await withApp(restored.services, async () => {
        expect(await restored.services.capabilities()).toMatchObject({
          codeSettings: { mode: 'native' },
          sandbox: false,
        })
        expect((await restored.engine.runWorkflow(saved.id, {})).output).toBe('object')
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('respects explicit environment and host overrides', async () => {
    vi.stubEnv('DSH_WORKFLOW_SANDBOX', 'off')
    for (const code of [undefined, { execute: async () => 42 }]) {
      const { services } = createStandaloneServices({ adapters: { code } })
      await withApp(services, async (app) => {
        expect((await services.capabilities()).codeSettings).toEqual(
          code ? { mode: 'custom', locked: 'host' } : { mode: 'off', locked: 'environment' },
        )
        expect(
          (
            await app.inject({
              method: 'PATCH',
              url,
              headers: csrf,
              payload: { mode: 'native', confirmNative: true },
            })
          ).statusCode,
        ).toBe(409)
      })
    }
  })
})
