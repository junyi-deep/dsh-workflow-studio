import { randomUUID } from 'node:crypto'
import { recordingToBrowserCommands, type BrowserRecording, type BrowserAdapter } from '@dsh-workflow/core'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'
import { describe, it, expect, vi } from 'vitest'
import { createStandaloneServices, type createStudioServer } from '../src/index.js'
import { csrf, now, withApp } from './helpers.js'

type App = ReturnType<typeof createStudioServer>
function graph(name: string, category: string, ...nodes: { type: string; config: Record<string, unknown> }[]) {
  const sequence = [{ type: 'manual-trigger' }, ...nodes, { type: 'end' }]
  return workflowDefinitionSchema.parse({
    name,
    category,
    nodes: sequence.map((node, i) => ({
      ...node,
      id: 'n' + i,
      name: '步骤 ' + i,
      position: { x: i * 230, y: 40 },
    })),
    edges: sequence.slice(1).map((_, i) => ({ id: 'e' + i, source: 'n' + i, target: 'n' + (i + 1) })),
  })
}
function setup() {
  const execute = vi.fn<BrowserAdapter['execute']>(async ({ input }) => ({ operation: input.operation }))
  const runtime = createStandaloneServices({
    database: ':memory:',
    recover: false,
    masterKey: randomUUID(),
    adapters: { browser: { execute } },
  })
  return { ...runtime, execute }
}

async function request(app: App, path: string, body?: object, status = 200) {
  const response = await app.inject({
    method: body ? 'POST' : 'GET',
    url: '/api/' + path,
    ...(body ? { headers: csrf, payload: body } : {}),
  })
  expect(response.statusCode, response.body.slice(0, 350)).toEqual(status)
  return response.json()
}

describe('folder tree and workflow transfers', () => {
  it('reads legacy metadata, filters recursively by segment and moves descendants without disarming versions', async () => {
    const { services, storage } = setup()
    const root = storage.createWorkflow(graph('日报', '财务'))
    const child = storage.createWorkflow(graph('订单', '财务/采购/订单'))
    storage.createWorkflow(graph('其他', '财务组'))
    await withApp(services, async (app) => {
      const edit = (body: object, status?: number) => request(app, 'library/folders', body, status)
      await edit({ action: 'create', path: '财务/采购/空目录' })
      await edit({ action: 'create', path: '财务/采购/空目录' }, 409)
      await edit({ action: 'create', path: '财务//无效' }, 400)
      expect(await request(app, 'library/folders')).toEqual(
        expect.arrayContaining([
          { path: '财务', count: 2 },
          { path: '财务/采购', count: 1 },
          { path: '财务/采购/空目录', count: 0 },
        ]),
      )
      const category = 'workflows?category=' + encodeURIComponent('财务')
      expect((await request(app, category)).total).toBe(1)
      expect((await request(app, category + '&recursive=true')).total).toBe(2)
      await edit({ action: 'rename', path: '财务', target: '财务/下级' }, 409)
      await edit({ action: 'remove', path: '财务' }, 409)
      await edit({ action: 'rename', path: '财务', target: '公司/财务' })
      expect(storage.getWorkflow(child.id)).toMatchObject({
        version: 1,
        definition: { category: '公司/财务/采购/订单' },
      })
      expect(storage.getWorkflowVersion(child.id, 1)?.definition.category).toBe('财务/采购/订单')
      await edit({ action: 'move', path: '公司/财务/采购/空目录', workflowIds: [root.id, randomUUID()] }, 409)
      expect(storage.getWorkflow(root.id)?.definition.category).toBe('公司/财务')
      await edit({ action: 'move', path: '公司/财务/采购/空目录', workflowIds: [root.id, child.id] })
      expect(storage.getWorkflow(child.id)?.definition.category).toBe('公司/财务/采购/空目录')
      await edit({ action: 'remove', path: '公司/财务/采购/订单' })
      await edit({ action: 'remove', path: 'general' }, 409)
    })
  })

  it('exports the full hierarchy and shared external dependencies, rebinds credentials and runs recompiled recordings', async () => {
    const from = setup(),
      to = setup()
    const recording: BrowserRecording = {
      version: '1.0',
      name: '订单查询',
      startedAt: now,
      initialUrl: 'https://example.test/app?apiKey=hidden-value',
      steps: [
        {
          id: 'password',
          timestamp: now,
          operation: 'fill',
          sensitive: true,
          locator: { kind: 'getByLabel', value: 'Input' },
          value: 'hidden-value',
        },
      ],
    }
    const script = from.storage.saveBrowserScript(recording, recordingToBrowserCommands(recording))
    from.storage.saveBrowserScript({ ...recording, name: '更新版本' }, [], { id: script.id, expectedVersion: 1 })
    const sourceCred = from.storage.saveCredential({
      name: '授权',
      type: 'api-key',
      fields: { apiKey: 'hidden-value' },
    })
    const local = to.storage.saveCredential({ name: '新授权', type: 'api-key', fields: { apiKey: 'local-value' } })
    const browser = {
      type: 'browser-script',
      config: {
        scriptId: script.id,
        scriptVersion: 1,
        bindings: { password: { credentialId: sourceCred.id, credentialField: 'apiKey' } },
      },
    }
    const child = from.storage.createWorkflow(graph('复用子流程', '共享', browser))
    const sub = { type: 'subworkflow', config: { workflowId: child.id } }
    const first = graph('主流程', '销售', sub, browser)
    first.settings.workspaceId = 'sender-workspace'
    first.settings.sessionId = 'sender-session'
    const w = from.storage.createWorkflow(first)
    from.storage.createWorkflow(graph('子目录流程', '销售/门店', sub))
    from.storage.createWorkflow(graph('不应导出', '销售部'))
    await withApp(from.services, async (app) => {
      await request(app, 'library/folders', { action: 'create', path: '销售/空文件夹' })
      const pack = await request(app, 'library/export', { folder: '销售' })
      expect(pack.roots).toHaveLength(2)
      expect(pack.workflows).toHaveLength(3)
      expect(pack.scripts).toHaveLength(1)
      expect(pack.folders).toContain('销售/空文件夹')
      expect(pack.credentials).toEqual(['credential-1'])
      const encoded = JSON.stringify(pack)
      for (const marker of [
        sourceCred.id,
        w.id,
        script.id,
        child.id,
        'hidden-value',
        'sender-session',
        'sender-workspace',
        '更新版本',
      ])
        expect(encoded).not.toContain(marker)
      const selected = await request(app, 'library/export', { workflowIds: [w.id, w.id, child.id] })
      expect(selected.workflows).toHaveLength(2)
      await withApp(to.services, async (destination) => {
        const bindings = { '0:credential-1': local.id }
        const input = { files: [pack], target: '归档', bindings }
        await request(destination, 'library/import', { ...input, bindings: {} }, 400)
        expect(to.storage.listBrowserScripts()).toHaveLength(0)
        const result = await request(destination, 'library/import', input, 201)
        expect(result.scriptCount).toBe(1)
        const records = to.storage.listWorkflows()
        expect(records).toHaveLength(3)
        const root = records.find((row) => row.definition.name === '主流程')!
        const copied = records.find((row) => row.definition.name === '复用子流程')!
        expect(root.definition.category).toBe('归档/销售')
        expect(root.definition.nodes[1].config.workflowId).toBe(copied.id)
        const newPin = root.definition.nodes[2].config
        expect(newPin.scriptId).not.toBe(script.id)
        expect(copied.definition.nodes[1].config).toEqual(newPin)
        expect(newPin).toMatchObject({ bindings: { password: { credentialId: local.id } } })
        expect(await to.services.workflows.get(root.id)).toMatchObject({ enabled: false })
        expect(await request(destination, 'library/folders')).toContainEqual({
          path: '归档/销售/空文件夹',
          count: 0,
        })
        const run = await to.engine.runWorkflow(root.id)
        expect(run.state).toBe('SUCCESS')
        expect(to.execute.mock.calls.map(([r]) => r.input.operation)).toEqual([
          'navigate',
          'fill',
          'navigate',
          'fill',
        ])
        expect(to.execute.mock.calls[1][0].input.value).toBe('local-value')
      })
    })
  })

  it('rolls back the complete batch including folders and scripts when a late graph fails validation', async () => {
    const { services, storage } = setup()
    await withApp(services, async (app) => {
      const plain = graph('本地导出', '已有目录')
      const bad = graph('无效', '新目录')
      bad.edges = []
      const pack = {
        format: 'dsh-workflows/1',
        roots: ['a'],
        folders: ['新目录/测试'],
        credentials: [],
        workflows: [{ id: 'a', definition: bad, version: 1 }],
        scripts: [
          {
            id: 'script-1',
            version: 1,
            recording: {
              version: '1.0',
              startedAt: now,
              name: '预览',
              steps: [{ id: 'a', timestamp: now, operation: 'wait', value: 10 }],
            },
          },
        ],
      }
      await request(app, 'library/import', { files: [plain, pack] }, 400)
      expect(storage.listBrowserScripts()).toHaveLength(0)
      expect(storage.listWorkflows()).toHaveLength(0)
      expect(await request(app, 'library/folders')).toEqual([{ path: 'general', count: 0 }])
      const result = await request(app, 'library/import', { files: [plain, plain], target: '归档' }, 201)
      expect(new Set(result.workflowIds).size).toBe(2)
      expect(storage.listWorkflows().every((item) => item.definition.category === '归档')).toBe(true)
    })
  })
})
