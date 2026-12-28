import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserAdapter, BrowserRecorderStep, BrowserRecording, BrowserScript } from '@dsh-workflow/core'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'
import { describe, expect, it, vi, type Mock } from 'vitest'
import { createPlaywrightBrowserServices } from '../../../dsh/browser.js'
import { createStandaloneServices, type createStudioServer } from '../src/index.js'
import { csrf, now, withApp } from './helpers.js'

type App = ReturnType<typeof createStudioServer>
const scripts = '/api/browser/scripts'
const locator = { kind: 'locator', value: '#search' } as const

function recording(...steps: Omit<BrowserRecorderStep, 'timestamp' | 'id'>[]): BrowserRecording {
  return {
    version: '1.0',
    startedAt: now,
    name: 'Search',
    steps: steps.map((step, i) => ({ ...step, id: 'step-' + i, timestamp: now })),
  }
}

function workflow(...scripts: Record<string, unknown>[]) {
  const nodes = [
    { id: 'start', type: 'manual-trigger' },
    ...scripts.map((config, i) => ({ id: 'script-' + i, type: 'browser-script', config })),
    { id: 'end', type: 'end' },
  ]
  return workflowDefinitionSchema.parse({
    name: 'Browser flow',
    nodes: nodes.map((node, i) => ({ ...node, name: node.id, position: { x: 240 * i, y: 0 } })),
    edges: nodes.slice(1).map((node, i) => ({ id: 'edge-' + i, source: nodes[i].id, target: node.id })),
  })
}

function pin(script: BrowserScript) {
  return { scriptId: script.id, scriptVersion: script.version }
}

async function save(app: App, recording: BrowserRecording): Promise<BrowserScript> {
  const result = await app.inject({ method: 'POST', url: scripts, headers: csrf, payload: { recording } })
  expect(result.statusCode, result.body).toBe(201)
  return result.json()
}

// Compile through the real recorder. Only the final browser I/O is substituted.
async function withLibrary(
  test: (
    app: App,
    runtime: ReturnType<typeof createStandaloneServices>,
    execute: Mock<BrowserAdapter['execute']>,
  ) => Promise<void>,
  browserDataDirectory?: string,
) {
  const recorder = createPlaywrightBrowserServices()
  const execute = vi.fn<BrowserAdapter['execute']>(async ({ input }) => ({ operation: input.operation }))
  const runtime = createStandaloneServices({
    recover: false,
    masterKey: randomUUID(),
    browser: recorder.services,
    browserDataDirectory,
    adapters: { browser: { ...recorder.adapter, execute } },
  })
  try {
    await withApp(runtime.services, (app) => test(app, runtime, execute))
  } finally {
    await recorder.close()
  }
}

describe('versioned browser scripts', () => {
  it('preserves pinned revisions after editing and replays them in the same run and browser session', async () => {
    await withLibrary(async (app, { services, engine, storage }, execute) => {
      const first = await save(app, {
        ...recording(
          { operation: 'fill', locator, value: '{{ input.term }}' },
          { operation: 'extract-text', locator },
        ),
        name: '  Search  ',
        initialUrl: 'https://example.test/',
      })
      expect(first.name).toBe('Search')
      expect(first.commands.map((c) => c.operation)).toEqual(['navigate', 'fill', 'extract-text'])
      const url = scripts + '/' + first.id
      const payload = { expectedVersion: 1, recording: recording({ operation: 'click', locator }) }
      const edit = () => app.inject({ method: 'PATCH', url, headers: csrf, payload })
      const updated = await edit()
      expect(updated.statusCode).toBe(200)
      const second = updated.json<BrowserScript>()
      expect(second).toMatchObject({ id: first.id, version: 2, createdAt: first.createdAt })
      const conflict = await edit()
      expect(conflict.statusCode).toBe(409)
      expect(conflict.json().error.code).toBe('SCRIPT_CONFLICT')
      expect((await app.inject(scripts)).json()).toEqual([
        { id: second.id, name: second.name, version: second.version },
      ])
      expect((await app.inject(url)).json()).toEqual(second)
      expect((await app.inject(url + '?version=1')).json()).toEqual(first)
      expect((await app.inject(url + '?version=3')).statusCode).toBe(404)
      expect((await app.inject(url + '?version=0')).statusCode).toBe(400)
      const missing = await app.inject({
        method: 'PATCH',
        url: scripts + '/' + randomUUID(),
        headers: csrf,
        payload,
      })
      expect(missing.statusCode).toBe(404)
      expect(storage.getBrowserScript(first.id, 1)).toEqual(first)

      const flow = await services.workflows.create(
        workflow({ ...pin(first), pageGroup: 'cart' }, { ...pin(second), pageGroup: 'cart' }, pin(second)),
      )
      const reopened = await app.inject('/api/workflows/' + flow.id)
      expect(reopened.json().definition.nodes[1].config).toMatchObject({ ...pin(first), pageGroup: 'cart' })
      execute.mockImplementation(async ({ input }) =>
        input.operation === 'extract-text' ? { text: 'Match' } : {},
      )
      const run = await engine.runWorkflow(flow.id, { term: 'sample' })
      expect(run.state).toBe('SUCCESS')
      const calls = execute.mock.calls.map(([request]) => request)
      expect(calls.map(({ input }) => [input.sessionId, input.operation])).toEqual([
        ['cart', 'navigate'],
        ['cart', 'fill'],
        ['cart', 'extract-text'],
        ['cart', 'click'],
        ['default', 'click'],
      ])
      expect(calls.every(({ runId }) => runId === run.id)).toBe(true)
      expect(calls[1].input.value).toBe('sample')
      expect(run.nodes.find((n) => n.nodeId === 'script-0')?.output).toMatchObject({
        scriptVersion: 1,
        extracted: ['Match'],
        last: { text: 'Match' },
      })
    })
  })

  it('rejects malformed recordings and client-supplied commands without publishing a revision', async () => {
    await withLibrary(async (app) => {
      const input = recording({ operation: 'click', locator })
      const invalid = [
        [{ recording: input, commands: [] }, 'VALIDATION_ERROR'],
        [{ recording: input, cdpEndpoint: 'http://127.0.0.1:9222' }, 'VALIDATION_ERROR'],
        [{ recording: { ...input, name: '  ' } }, 'SCRIPT_NAME'],
        [{ recording: { ...input, name: 'x'.repeat(161) } }, 'SCRIPT_NAME'],
        [{ recording: recording() }, 'EMPTY_SCRIPT'],
        [{ recording: recording({ operation: 'click' }) }, 'LOCATOR_REQUIRED'],
        [{ recording: { ...input, steps: [...input.steps, ...input.steps] } }, 'DUPLICATE_STEP'],
        [{ recording: recording({ operation: 'navigate' }) }, 'INVALID_RECORDING'],
        [
          { recording: recording({ operation: 'select', locator, sensitive: true, value: 'private-choice' }) },
          'INVALID_SENSITIVE_OPERATION',
        ],
        [{ recording: { ...input, initialUrl: 'file:///test' } }, 'BROWSER_URL_BLOCKED'],
        [{ recording: { ...input, initialUrl: 'https://user:pass@example.test' } }, 'BROWSER_URL_BLOCKED'],
      ] as const
      for (const [payload, code] of invalid) {
        const result = await app.inject({ method: 'POST', url: scripts, headers: csrf, payload })
        expect(result.statusCode, result.body).toBe(400)
        expect(result.json().error.code).toBe(code)
        expect(result.body).not.toContain('private-choice')
      }
      expect((await app.inject(scripts)).json()).toEqual([])
    })
  })

  it('leaves the library unchanged if the recorder returns an invalid compilation', async () => {
    const { services, storage } = createStandaloneServices({
      recover: false,
      browser: { status: () => ({}), generate: () => ({ commands: 'invalid' }) },
    })
    await withApp(services, async (app) => {
      const result = await app.inject({
        method: 'POST',
        url: scripts,
        headers: csrf,
        payload: { recording: recording({ operation: 'click', locator }) },
      })
      expect(result.statusCode).toBe(502)
      expect(result.json().error.code).toBe('INVALID_ADAPTER_RESPONSE')
      expect(storage.listBrowserScripts()).toEqual([])
    })
  })

  it('blocks missing revisions, invalid session names and disabled page evaluation before replay', async () => {
    await withLibrary(async (app, { services }, execute) => {
      const saved = await save(app, recording({ operation: 'evaluate', value: '1' }))
      const validate = async (config: Record<string, unknown>) =>
        (
          await app.inject({
            method: 'POST',
            url: '/api/workflows/validate',
            headers: csrf,
            payload: { definition: workflow(config) },
          })
        ).json()
      expect((await validate({ ...pin(saved), scriptVersion: 99 })).errors).toContainEqual(
        expect.objectContaining({ nodeId: 'script-0', code: 'SCRIPT_NOT_FOUND' }),
      )
      expect((await validate({ ...pin(saved), pageGroup: 'bad name' })).errors).toContainEqual(
        expect.objectContaining({ code: 'INVALID_BROWSER_SESSION' }),
      )
      expect((await validate(pin(saved))).warnings).toContainEqual(
        expect.objectContaining({ code: 'NODE_UNAVAILABLE' }),
      )
      const flow = await services.workflows.create(workflow(pin(saved)))
      const run = await app.inject({ method: 'POST', url: '/api/workflows/' + flow.id + '/run', headers: csrf })
      expect(run.statusCode).toBe(400)
      expect(run.json().error.code).toBe('INVALID_WORKFLOW')
      expect(execute).not.toHaveBeenCalled()
    })
  })

  it('redacts recordings and requires a valid step binding before exposing a credential to the adapter', async () => {
    await withLibrary(async (app, { services, engine, storage }, execute) => {
      const original = 'recorder-private-value'
      const secret = 'runtime-private-value'
      const input = recording({
        operation: 'fill',
        locator: { kind: 'getByLabel', value: 'Password' },
        value: original,
        url: 'https://example.test/?token=' + original,
      })
      const preview = await app.inject({
        method: 'POST',
        url: '/api/browser/recorder/generate',
        headers: csrf,
        payload: { recording: input },
      })
      expect(preview.statusCode).toBe(200)
      expect(preview.json().script).toContain('DSH_STEP_1')
      expect(preview.json().script).not.toContain('browser.close')
      expect(preview.body).not.toContain(original)
      const saved = await save(app, input)
      expect(saved.commands).toEqual(preview.json().commands)
      expect(saved.recording.steps[0]).toMatchObject({ sensitive: true, value: '[REDACTED]' })
      expect(JSON.stringify(storage.getBrowserScript(saved.id))).not.toContain(original)
      const credential = storage.saveCredential({ name: 'Login', type: 'api-key', fields: { apiKey: secret } })
      const bind = (credentialField: string) => ({
        ...pin(saved),
        bindings: { 'step-0': { credentialId: credential.id, credentialField } },
      })
      const flow = await services.workflows.create(workflow(pin(saved)))
      const replay = () => app.inject({ method: 'POST', url: '/api/workflows/' + flow.id + '/run', headers: csrf })
      const missing = await services.workflows.validate(flow.id)
      expect(missing.warnings).toContainEqual(expect.objectContaining({ code: 'MISSING_SECURE_INPUT' }))
      expect((await replay()).statusCode).toBe(400)
      await services.workflows.update(flow.id, workflow(bind('missing')), 1)
      expect((await replay()).statusCode).toBe(400)
      expect(execute).not.toHaveBeenCalled()

      await services.workflows.update(flow.id, workflow(bind('apiKey')), 2)
      const path = '/api/credentials/' + credential.id
      const remove = () => app.inject({ method: 'DELETE', url: path, headers: csrf })
      expect((await app.inject(path + '/references')).json()).toEqual([
        { id: flow.id, name: flow.definition.name },
      ])
      const blocked = await remove()
      expect(blocked.statusCode).toBe(409)
      expect(blocked.json().error.code).toBe('CREDENTIAL_IN_USE')
      execute.mockImplementationOnce(async ({ input }) => ({ echo: input.value }))
      const started = await replay()
      expect(started.statusCode, started.body).toBe(202)
      const run = await engine.waitForRun(started.json().id)
      expect(run.state).toBe('SUCCESS')
      expect(execute.mock.calls[0][0].input.value).toBe(secret)
      expect((await app.inject('/api/runs/' + run.id)).body).not.toContain(secret)
      expect(JSON.stringify(storage.getBrowserScript(saved.id))).not.toContain(secret)

      execute.mockRejectedValueOnce(new Error('Unexpected browser failure: ' + secret))
      const failed = await engine.waitForRun((await replay()).json().id)
      expect(failed.state).toBe('FAILED')
      expect(failed.error).toContain('第 1 步')
      expect(JSON.stringify(failed)).not.toContain('Unexpected browser failure')
      expect(JSON.stringify(failed)).not.toContain(secret)
      expect((await app.inject('/api/runs/' + failed.id + '/logs')).body).not.toContain(secret)
      // Removing the binding in v4 must not invalidate an in-flight run pinned to v3.
      let finish!: () => void
      const gate = new Promise<void>((resolve) => {
        finish = resolve
      })
      execute.mockImplementationOnce(() => gate)
      const active = await replay()
      try {
        await services.workflows.update(flow.id, workflow(pin(saved)), 3)
        expect((await remove()).statusCode).toBe(409)
      } finally {
        finish()
      }
      expect((await engine.waitForRun(active.json().id)).state).toBe('SUCCESS')
      expect((await remove()).statusCode).toBe(204)
    })
  })

  it('serves only a run-owned screenshot step and confines its artifact path', async () => {
    const base = await mkdtemp(join(tmpdir(), 'script-artifacts-'))
    const root = join(base, 'artifacts')
    const pixel = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    try {
      await mkdir(root)
      await writeFile(join(root, 'shot.png'), pixel)
      await writeFile(join(base, 'outside.png'), pixel)
      await withLibrary(async (app, { services, engine }, execute) => {
        const saved = await save(
          app,
          recording({ operation: 'click', locator }, { operation: 'screenshot' }, { operation: 'screenshot' }),
        )
        // Even an output shaped like a screenshot must belong to a screenshot command.
        execute
          .mockResolvedValueOnce({ operation: 'screenshot', path: 'shot.png' })
          .mockResolvedValueOnce({ operation: 'screenshot', path: 'shot.png' })
          .mockResolvedValueOnce({ operation: 'screenshot', path: '../outside.png' })
        const flow = await services.workflows.create(workflow(pin(saved)))
        const run = await engine.runWorkflow(flow.id)
        expect(run.state).toBe('SUCCESS')
        const node = run.nodes.find((n) => n.nodeId === 'script-0')!
        const path = '/api/runs/' + run.id + '/nodes/' + node.id + '/screenshot'
        const image = await app.inject(path + '?step=2')
        expect(image.statusCode).toBe(200)
        expect(image.headers['content-type']).toBe('image/png')
        expect(image.headers['cache-control']).toBe('private, no-store')
        expect(image.rawPayload).toEqual(pixel)
        for (const suffix of ['', '?step=1', '?step=4'])
          expect((await app.inject(path + suffix)).statusCode).toBe(404)
        for (const step of ['0', '-1', '1.5', '5002'])
          expect((await app.inject(path + '?step=' + step)).statusCode).toBe(400)
        expect((await app.inject(path + '?step=3')).statusCode).toBe(403)
        const another = await engine.runWorkflow(flow.id)
        expect((await app.inject(path.replace(run.id, another.id) + '?step=2')).statusCode).toBe(404)
      }, root)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})
