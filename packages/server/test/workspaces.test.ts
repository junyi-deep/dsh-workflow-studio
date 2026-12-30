import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Storage } from '@dsh-workflow/core'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'
import { createStandaloneServices } from '../src/index.js'
import { WorkspaceBindings, type WorkspaceProvider } from '../src/workspaces.js'
import { cleanWorkflow } from '../src/skill-data.js'
import { csrf, withApp } from './helpers.js'

function directory() {
  const spaces = new Map([
    ['north', new Map([['manual', '已有会话']])],
    ['south', new Map<string, string>()],
  ])
  let count = 0
  const has = (id: string, pin?: string) => spaces.has(id) && (!pin || !!spaces.get(id)?.has(pin))
  const host = {
    available: () => true,
    list: async () =>
      Array.from(spaces, ([id, items]) => ({
        id,
        title: id,
        sessions: Array.from(items, ([id, title]) => ({ id, title })),
      })),
    has,
    create: vi.fn(async (id: string) => {
      const session = 'auto-' + ++count
      await Promise.resolve()
      spaces.get(id)?.set(session, '新会话')
      return session
    }),
    activate: vi.fn(async (id: string, session: string) => {
      if (!has(id, session)) throw Error('Unavailable')
    }),
    rename: vi.fn(async (session: string, title: string) => {
      for (const space of spaces.values()) if (space.has(session)) space.set(session, title)
    }),
  } satisfies WorkspaceProvider
  return { host, spaces }
}

const signal = new AbortController().signal
function workflow() {
  return workflowDefinitionSchema.parse({
    name: '发运检查',
    nodes: ['manual-trigger', 'agent', 'skill', 'end'].map((type, i) => ({
      type,
      id: 'n' + i,
      name: type,
      position: { x: i * 256, y: 0 },
      config: [{}, { agent: 'standard', prompt: 'ping' }, { skill: 'process', parameters: {} }, {}][i],
    })),
    edges: [1, 2, 3].map((i) => ({ id: 'e' + i, source: 'n' + (i - 1), target: 'n' + i })),
  })
}
describe('Workflow workspace bindings', () => {
  it('binds a native conversation before returning a create response and adopts concurrent draft requests once', async () => {
    const { host, spaces } = directory()
    spaces.set('', new Map())
    const { services } = createStandaloneServices({
      database: ':memory:',
      recover: false,
      dsh: { workspaces: host, listModels: () => [], listAgents: () => [], listSkills: () => [] },
    })
    await withApp(services, async (app) => {
      const post = async (url: string, payload: Record<string, unknown>) => {
        const result = await app.inject({ url: '/api/' + url, method: 'POST', payload, headers: csrf })
        expect(result.statusCode, result.body).toBeLessThan(300)
        return result.json()
      }
      const open = (payload: Record<string, unknown>) => post('dsh/designer-session', payload)
      const definition = workflow()
      const first = await post('workflows', { definition })
      expect(host.create).toHaveBeenCalledTimes(1)
      expect(spaces.get('')?.get('auto-1')).toBe(definition.name)
      expect(await open({ workflowId: first.id })).toEqual({ sessionId: 'auto-1' })
      expect(first.definition.settings.sessionId).toBeUndefined()
      const draftSessionKey = crypto.randomUUID()
      const drafts = await Promise.all([open({ draftSessionKey }), open({ draftSessionKey })])
      expect(drafts[0]).toEqual(drafts[1])
      const second = await post('workflows', { definition, draftSessionKey })
      expect(await open({ workflowId: second.id })).toEqual({ sessionId: 'auto-2' })
      definition.settings.workspaceId = 'north'
      definition.settings.sessionId = 'manual'
      const pinned = await post('workflows', { definition })
      expect(await open({ workflowId: pinned.id })).toEqual({ sessionId: 'manual' })
      expect(host.create).toHaveBeenCalledTimes(2)
      expect(host.activate).not.toHaveBeenCalled()
    })
  })
  it('holds one automatic identity across concurrent branches and storage restarts, isolates identical names and recovers a failed rename', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'studio-workspace-'))
    const filename = join(tmp, 'state.db')
    const { host, spaces } = directory()
    let db = new Storage(filename)
    try {
      const a = db.createWorkflow(workflow())
      const b = db.createWorkflow(workflow())
      const first = new WorkspaceBindings(db, host)
      first.setDefault('north')
      host.rename.mockRejectedValueOnce(Error('test title unavailable'))
      await expect(first.parent(a.id, a.definition, signal)).rejects.toMatchObject({ code: 'SESSION_UNAVAILABLE' })
      const ids = await Promise.all(Array.from({ length: 8 }, () => first.parent(a.id, a.definition, signal)))
      expect(new Set(ids)).toEqual(new Set(['auto-1']))
      expect(host.create).toHaveBeenCalledTimes(1)
      expect(spaces.get('north')?.get('auto-1')).toBe(a.definition.name)
      expect(await first.parent(b.id, b.definition, signal)).toBe('auto-2')
      db.close()
      db = new Storage(filename)
      const next = new WorkspaceBindings(db, host)
      const renamed = { ...a.definition, name: '新的名称' }
      expect(await next.parent(a.id, renamed, signal)).toBe('auto-1')
      expect(spaces.get('north')?.get('auto-1')).toBe('新的名称')
      expect(host.create).toHaveBeenCalledTimes(2)
      expect((await next.list(signal, a.id)).automatic).toEqual({ north: 'auto-1' })
      spaces.get('north')?.delete('auto-1')
      expect(await next.parent(a.id, renamed, signal)).toBe('auto-3')
    } finally {
      db.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
  it('keeps explicit bindings scoped, never silently recreates them and strips machine-local IDs from exports', async () => {
    const { host, spaces } = directory()
    const db = new Storage()
    try {
      const bindings = new WorkspaceBindings(db, host)
      bindings.setDefault('south')
      const manual = workflow()
      manual.settings.workspaceId = 'north'
      manual.settings.sessionId = 'manual'
      const { id } = db.createWorkflow(manual)
      expect(await bindings.parent(id, manual, signal)).toBe('manual')
      expect(host.rename).not.toHaveBeenCalled()
      expect(spaces.get('north')?.get('manual')).toBe('已有会话')
      const portable = cleanWorkflow(manual, new Map())
      expect(portable.settings).not.toHaveProperty('sessionId')
      expect(portable.settings).not.toHaveProperty('workspaceId')
      manual.settings.workspaceId = 'south'
      await expect(bindings.parent(id, manual, signal)).rejects.toMatchObject({ code: 'SESSION_UNAVAILABLE' })
      manual.settings.workspaceId = 'north'
      spaces.get('north')?.delete('manual')
      await expect(bindings.parent(id, manual, signal)).rejects.toMatchObject({ code: 'SESSION_UNAVAILABLE' })
      expect(host.create).not.toHaveBeenCalled()
      const aborted = AbortSignal.abort()
      await expect(bindings.parent(id, manual, aborted)).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      db.close()
    }
  })
  it('checks defaults at the API and routes both Agent and Skill nodes to the same session, preserving node overrides', async () => {
    const { host } = directory()
    const calls: (string | undefined)[] = []
    const { services, engine } = createStandaloneServices({
      recover: false,
      dsh: { workspaces: host, listModels: () => [], listAgents: () => [], listSkills: () => [] },
      adapters: {
        agent: {
          run: async ({ input }) => {
            calls.push(input.parentId)
            return { output: 'OK' }
          },
        },
        skill: {
          execute: async ({ input }) => {
            calls.push(input.parentId)
            return 'OK'
          },
        },
      },
    })
    await withApp(services, async (app) => {
      const url = '/api/dsh/workspaces'
      const change = (workspaceId: string | null) =>
        app.inject({ method: 'PATCH', url: url + '/default', headers: csrf, payload: { workspaceId } })
      expect((await change('invalid')).statusCode).toBe(409)
      expect((await change('north')).statusCode).toBe(200)
      expect((await app.inject({ method: 'GET', url })).json()).toMatchObject({
        available: true,
        defaultId: 'north',
      })
      const definition = workflow()
      const { id } = engine.saveWorkflow(definition)
      expect((await engine.runWorkflow(id, {})).state).toBe('SUCCESS')
      expect(calls).toEqual(['auto-1', 'auto-1'])
      definition.settings.workspaceId = 'south'
      definition.nodes[2].config.parentId = 'manual'
      engine.updateWorkflow(id, definition, 1)
      expect((await engine.runWorkflow(id, {})).state).toBe('SUCCESS')
      expect(calls.slice(2)).toEqual(['auto-2', 'manual'])
      expect((await change(null)).json()).toEqual({ defaultId: null })
    })
  })
})
