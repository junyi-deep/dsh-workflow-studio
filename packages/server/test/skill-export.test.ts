import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { recordingToBrowserCommands, type BrowserRecording } from '@dsh-workflow/core'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'
import { strFromU8, unzipSync } from 'fflate'
import { describe, it, expect } from 'vitest'
import { createPlaywrightBrowserServices } from '../../../dsh/browser.js'
import { createStandaloneServices, type createStudioServer } from '../src/index.js'
import { csrf, makeServices, now, record, withApp, workflowId } from './helpers.js'

const exec = promisify(execFile)
const url = '/api/skills/export'
type App = ReturnType<typeof createStudioServer>
const recording: BrowserRecording = {
  name: '签收回执',
  version: '1.0',
  startedAt: now,
  initialUrl: 'https://user:private123@example.test/orders?token=private123&batch=3',
  steps: [
    {
      id: 'password',
      timestamp: now,
      operation: 'fill',
      locator: { kind: 'getByLabel', value: 'API Key' },
      value: 'private123',
    },
    {
      id: 'capture',
      timestamp: now,
      operation: 'screenshot',
      value: { fullPage: true, path: 'private123.png' },
      network: { method: 'GET', url: 'https://example.test/private123' },
    },
  ],
}
function workflow(...nodes: { type: string; config: Record<string, unknown> }[]) {
  const full = [{ type: 'manual-trigger' }, ...nodes, { type: 'end' }]
  return workflowDefinitionSchema.parse({
    name: '../工作台 demo:\n  - "#"',
    nodes: full.map((n, i) => ({ ...n, id: 'n' + i, name: 'Node ' + i, position: { x: 200 * i, y: 0 } })),
    edges: full.slice(1).map((_, i) => ({ id: 'e' + i, source: 'n' + i, target: 'n' + (i + 1) })),
  })
}
async function exportSkill(app: App, payload: object) {
  const response = await app.inject({ method: 'POST', url, headers: csrf, payload })
  expect(response.statusCode).toBe(200)
  expect(response.headers['content-type']).toBe('application/zip')
  expect(response.headers['cache-control']).toBe('no-store')
  const filename = String(response.headers['content-disposition'])
  expect(filename).toMatch(/^attachment; filename="dsh-[a-z0-9-]+\.zip"$/)
  const root = filename.split('"')[1].slice(0, -4)
  const files: Record<string, string> = {}
  for (const [path, data] of Object.entries(unzipSync(response.rawPayload))) {
    expect(path.startsWith(root + '/')).toBe(true)
    expect(path).toMatch(/^[a-z0-9-]+\/(?:SKILL\.md|(?:scripts|references)\/[\w-]+\.[\w]+)$/)
    files[path.slice(root.length + 1)] = strFromU8(data)
  }
  expect(files['SKILL.md']).toContain('---\nname: ' + root + '\ndescription: ')
  expect(files['references/guide.md']).toContain('node scripts/import.mjs')
  return files
}

describe('portable skills', () => {
  it('exports a standalone Playwright script without sensitive values, CDP, runtime data or automatic close', async () => {
    await withApp(makeServices(), async (app) => {
      const files = await exportSkill(app, {
        recording: { ...recording, cdpEndpoint: 'ws://127.0.0.1:9222/devtools/browser/private123' },
      })
      expect(Object.values(files).join(' ')).not.toMatch(
        /private123|devtools\/browser|127\.0\.0\.1:9222|browser\.close|page\.close/,
      )
      expect(files['scripts/recording-1.mjs']).toContain("secret('DSH_STEP_1')")
      const ref = JSON.parse(files['references/recording-1.json'])
      expect(ref.steps[0]).toMatchObject({ value: '[REDACTED]', sensitive: true })
      expect(ref.initialUrl).toContain('batch=3')
      expect(JSON.parse(files['references/manifest.json']).workflows).toEqual([])
    })
  })

  it('cleans nested secrets in a draft, moves sandbox source to scripts and never modifies the source', async () => {
    const source = workflow(
      {
        type: 'http',
        config: {
          url: 'https://host/?api_key=private123',
          headers: { Authorization: 'Bearer private123' },
          body: { accessToken: 'private123' },
          credentialId: 'old-key',
        },
      },
      { type: 'code-python', config: { code: 'token = "a long private123"\nreturn input' } },
      { type: 'agent', config: { parentId: 'private123', prompt: 'Bearer private123' } },
    )
    source.exampleInput = {
      db: { password: 'private123' },
      cdpEndpoint: 'http://127.0.0.1:9222',
      sessionId: 'private123',
    }
    const original = structuredClone(source)
    await withApp(makeServices(), async (app) => {
      const files = await exportSkill(app, { definition: source })
      expect(Object.values(files).join(' ')).not.toMatch(/old-key|private123|9222/)
      expect(files['scripts/code-1.py']).toContain('return input')
      expect(files['scripts/code-1.py']).toContain('[REDACTED]')
      expect(JSON.parse(files['references/manifest.json']).credentials).toEqual(['credential-1'])
      expect(source).toEqual(original)
    })
  })

  it('preserves authored comparisons, lookups and business IDs while removing host state and literals', async () => {
    const template = { parentId: '{{ input.parentId }}', runId: '{{input.runId}}' }
    const code = [
      'const token = input["value"].trim()',
      'if (token === input.expected) return { parentId: input.parentId }',
      'return false',
    ].join('\n')
    const condition = 'item.token == input.expected'
    const source = workflow(
      { type: 'filter', config: { condition } },
      { type: 'template', config: { template } },
      { type: 'code-javascript', config: { code } },
      { type: 'code-python', config: { code: 'api_key = "private123"\nreturn input' } },
      { type: 'agent', config: { parentId: 'private123' } },
      { type: 'skill', config: { parentId: 'private123', parameters: template } },
      {
        type: 'code-typescript',
        config: {
          code: 'const token: string = input.value.trim(); const secret: string = "private123"; return token',
        },
      },
    )
    source.exampleInput = { parentId: 'order-100', runId: 'batch-A' }
    await withApp(makeServices(), async (app) => {
      const files = await exportSkill(app, { definition: source })
      expect(Object.values(files).join(' ')).not.toContain('private123')
      const { nodes, exampleInput } = JSON.parse(files['references/workflow.json'])
      expect(exampleInput).toEqual(source.exampleInput)
      expect(nodes[1].config.condition).toBe(condition)
      expect(nodes[2].config.template).toEqual(template)
      expect(files['scripts/code-1.js']).toBe(code)
      expect(files['scripts/code-2.py']).toBe('api_key = "[REDACTED]"\nreturn input')
      expect(files['scripts/code-3.ts']).toBe(
        'const token: string = input.value.trim(); const secret: string = "[REDACTED]"; return token',
      )
      expect(nodes[5].config).not.toHaveProperty('parentId')
      expect(nodes[6].config).toEqual({ parameters: template })
    })
  })

  it('masks query credentials in URLs and HTTP fields without rewriting unrelated config or safe references', async () => {
    const source = workflow({
      type: 'http',
      config: {
        url: 'https://example.test/?sig=private123&%73ignature=private123&token={{ input.value }}&batch=10',
        auth: 'api-key',
        query: {
          key: 'private123',
          auth: 'private123',
          code: 'private123',
          signature: 'private123',
          SIG: 'private123',
          access_token: '{{ input.token }}',
          page: 2,
        },
        body: { code: 'sku-42', parentId: 'order-100' },
      },
    })
    await withApp(makeServices(), async (app) => {
      const files = await exportSkill(app, { definition: source })
      expect(Object.values(files).join(' ')).not.toContain('private123')
      expect(JSON.parse(files['references/workflow.json']).nodes[1].config).toEqual({
        url: 'https://example.test/?sig=[REDACTED]&%73ignature=[REDACTED]&token={{ input.value }}&batch=10',
        auth: 'api-key',
        query: {
          key: '[REDACTED]',
          auth: '[REDACTED]',
          code: '[REDACTED]',
          signature: '[REDACTED]',
          SIG: '[REDACTED]',
          access_token: '{{ input.token }}',
          page: 2,
        },
        body: { code: 'sku-42', parentId: 'order-100' },
      })
    })
  })

  it('retains an open step URL, masks signatures and rejects invalid open addresses', async () => {
    const step = { id: 'first', operation: 'open', timestamp: now }
    const input = {
      ...recording,
      initialUrl: undefined,
      steps: [{ ...step, url: 'https://example.test/?sig=private123&n=4' }],
    }
    await withApp(makeServices(), async (app) => {
      const files = await exportSkill(app, { recording: input })
      expect(Object.values(files).join(' ')).not.toContain('private123')
      expect(files['scripts/recording-1.mjs']).toContain('page.goto("https://example.test/?sig=[REDACTED]&n=4")')
      expect(JSON.parse(files['references/recording-1.json']).steps[0]).toEqual({
        ...step,
        url: 'https://example.test/?sig=[REDACTED]&n=4',
      })
      const response = await app.inject({
        method: 'POST',
        url,
        headers: csrf,
        payload: {
          recording: { ...input, steps: [{ ...step, url: 'file:///tmp/demo' }] },
        },
      })
      expect(response.statusCode).toBe(400)
    })
  })

  it('rejects unsafe operations, missing resources, conflicts and recursive references', async () => {
    const services = makeServices()
    services.workflows.get = () => record(workflow({ type: 'subworkflow', config: { workflowId } }))
    await withApp(services, async (app) => {
      const check = async (payload: object, status: number) => {
        const response = await app.inject({ method: 'POST', url, headers: csrf, payload })
        expect(response.statusCode, response.body).toBe(status)
        expect(response.body).not.toContain('private123')
      }
      await check({ workflowId, expectedVersion: 2 }, 409)
      await check({ workflowId, expectedVersion: 1 }, 400)
      await check({ workflowId }, 400)
      await check({ definition: workflow(), recording }, 400)
      await check({ recording: { ...recording, steps: [] } }, 400)
      await check({ recording: { ...recording, steps: [{ ...recording.steps[0], operation: 'evaluate' }] } }, 400)
      await check(
        { recording: { ...recording, steps: [{ id: 'wait', timestamp: now, operation: 'wait', value: 30001 }] } },
        400,
      )
      await check(
        { definition: workflow({ type: 'browser-script', config: { scriptId: randomUUID(), scriptVersion: 2 } }) },
        503,
      )
      expect((await app.inject({ url, method: 'POST', payload: { recording } })).statusCode).toBe(403)
    })
  })

  it('limits the number of included script copies before ZIP assembly', async () => {
    const source = createStandaloneServices({ recover: false, masterKey: randomUUID() })
    const commands = recordingToBrowserCommands(recording)
    const definition = workflow(
      ...Array.from({ length: 65 }, () => ({
        type: 'browser-script',
        config: { scriptId: source.storage.saveBrowserScript(recording, commands).id, scriptVersion: 1 },
      })),
    )
    await withApp(source.services, async (app) => {
      const response = await app.inject({ method: 'POST', url, headers: csrf, payload: { definition } })
      expect(response.statusCode).toBe(413)
      expect(response.json().error.code).toBe('SKILL_TOO_LARGE')
    })
  })

  it('imports immutable dependency snapshots using the included Node script on a different authenticated host', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'studio-skill-'))
    const source = createStandaloneServices({ recover: false, masterKey: randomUUID() })
    const adapter = createPlaywrightBrowserServices()
    const target = createStandaloneServices({
      recover: false,
      masterKey: randomUUID(),
      browser: adapter.services,
      adapters: { browser: adapter.adapter },
    })
    const token = randomUUID()
    const pin = source.storage.saveBrowserScript(recording, recordingToBrowserCommands(recording))
    source.storage.saveBrowserScript({ ...recording, name: 'wrong-revision' }, pin.commands, {
      id: pin.id,
      expectedVersion: 1,
    })
    const secret = source.storage.saveCredential({
      name: 'origin',
      type: 'api-key',
      fields: { apiKey: 'private123' },
    })
    const targetSecret = target.storage.saveCredential({
      name: 'destination',
      type: 'api-key',
      fields: { apiKey: 'destination-only' },
    })
    const child = source.storage.createWorkflow(
      workflow({ type: 'code-javascript', config: { code: 'return input' } }),
    )
    const sub = { type: 'subworkflow', config: { workflowId: child.id } }
    const browser = {
      type: 'browser-script',
      config: {
        scriptId: pin.id,
        scriptVersion: 1,
        bindings: { password: { credentialId: secret.id, credentialField: 'apiKey' } },
      },
    }
    const root = source.storage.createWorkflow(workflow(sub, browser, browser, sub))
    try {
      await withApp(source.services, async (app) => {
        const files = await exportSkill(app, { workflowId: root.id, expectedVersion: 1 })
        const content = Object.values(files).join(' ')
        for (const hidden of ['private123', 'wrong-revision', secret.id, pin.id, child.id, root.id])
          expect(content).not.toContain(hidden)
        for (const [file, data] of Object.entries(files)) {
          const path = join(dir, file)
          await mkdir(dirname(path), { recursive: true })
          await writeFile(path, data)
        }
        await exec(process.execPath, ['--check', join(dir, 'scripts/recording-1.mjs')])
        const missing = await app.inject({
          method: 'POST',
          url,
          headers: csrf,
          payload: {
            definition: workflow({ type: 'browser-script', config: { scriptId: pin.id, scriptVersion: 999 } }),
          },
        })
        expect(missing.statusCode).toBe(404)
      })
      const script = join(dir, 'scripts/import.mjs')
      const preview = JSON.parse((await exec(process.execPath, [script])).stdout)
      expect(preview).toMatchObject({
        workflows: ['workflow-1', 'workflow'],
        recordings: ['recording-1'],
        preview: true,
      })
      await expect(exec(process.execPath, [script, '--api', 'http://example.test/api'])).rejects.toThrow(/HTTPS/)
      await withApp(
        target.services,
        async (app) => {
          const api = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/api'
          const env = { STUDIO_TOKEN: token }
          await expect(exec(process.execPath, [script, '--api', api], { env })).rejects.toThrow(
            /STUDIO_CREDENTIALS/,
          )
          const wrong = target.storage.saveCredential({
            name: 'different-fields',
            type: 'api-key',
            fields: { token: 'wrong-field' },
          })
          await expect(
            exec(process.execPath, [script, '--api', api], {
              env: { ...env, STUDIO_CREDENTIALS: JSON.stringify({ 'credential-1': wrong.id }) },
            }),
          ).rejects.toThrow(/缺少所需字段/)
          expect(target.storage.listBrowserScripts()).toHaveLength(0)
          const imported = await exec(process.execPath, [script, '--api', api], {
            env: { ...env, STUDIO_CREDENTIALS: JSON.stringify({ 'credential-1': targetSecret.id }) },
          })
          const { workflowId: id, scriptIds, workflowIds } = JSON.parse(imported.stdout)
          expect(workflowIds).toHaveLength(2)
          expect(scriptIds).toHaveLength(1)
          expect(id).not.toBe(root.id)
          expect(scriptIds[0]).not.toBe(pin.id)
          const restored = await target.services.workflows.get(id)
          expect(restored).toMatchObject({ runCount: 0, enabled: false })
          expect(restored.definition.nodes[2].config).toMatchObject({
            scriptId: scriptIds[0],
            scriptVersion: 1,
            bindings: { password: { credentialId: targetSecret.id } },
          })
          expect(restored.definition.nodes[1].config.workflowId).toBe(workflowIds[0])
          expect((await target.services.workflows.get(workflowIds[0])).definition.nodes[1].config.code).toBe(
            'return input',
          )
          expect(target.storage.getBrowserScript(scriptIds[0])?.name).toBe(recording.name)
        },
        { authToken: token },
      )
    } finally {
      await adapter.close()
      await rm(dir, { recursive: true, force: true })
    }
  }, 20000)
})
