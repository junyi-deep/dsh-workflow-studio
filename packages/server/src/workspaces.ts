import type { FastifyInstance } from 'fastify'
import { WorkflowError, type Storage } from '@dsh-workflow/core'
import type { WorkflowDefinition } from '@dsh-workflow/shared'
import { z } from 'zod'
import { responseSignal } from './cancellation.js'
import { StudioError, unavailable } from './errors.js'
import { parseInput } from './validation.js'
import type { StudioServices } from './types.js'

interface Workspace {
  id: string
  title: string
  path?: string
  sessions: { id: string; title: string; engine?: string }[]
}

// Additional kernels can implement the same directory and identity contract.
// Host-specific objects, chat content and cwd values never enter workflow JSON.
export interface WorkspaceProvider {
  available(): boolean
  list(signal: AbortSignal): Promise<Workspace[]>
  has(workspaceId: string, sessionId?: string): boolean
  activate(workspaceId: string, sessionId: string): Promise<void>
  create(workspaceId: string): Promise<string>
  rename(sessionId: string, title: string): Promise<void>
}

export class WorkspaceBindings {
  private readonly queue = new Map<string, Promise<void>>()
  private readonly drafts = new Map<string, { workspace: string; created: number; session: Promise<string> }>()
  constructor(
    private storage: Storage,
    private provider?: WorkspaceProvider,
  ) {}

  private current() {
    const row = this.storage.db
      .prepare('SELECT workspace_id FROM workflow_workspace_defaults WHERE singleton=1')
      .get()
    return row ? String(row.workspace_id) : null
  }
  async list(signal: AbortSignal, workflowId?: string) {
    const available = !!this.provider?.available()
    const bindings = workflowId
      ? this.storage.db
          .prepare('SELECT workspace_id, session_id FROM workflow_workspace_sessions WHERE workflow_id=?')
          .all(workflowId)
      : []
    return {
      available,
      defaultId: this.current(),
      items: available ? await this.provider!.list(signal) : [],
      automatic: Object.fromEntries(bindings.map((row) => [String(row.workspace_id), String(row.session_id)])),
    }
  }
  setDefault(id: string | null) {
    if (id) {
      if (!this.provider?.available()) throw unavailable('Workspace')
      if (!this.provider.has(id))
        throw new StudioError(409, 'WORKSPACE_GONE', '工作区已不存在，请刷新后重新选择。')
      this.storage.db
        .prepare('INSERT OR REPLACE INTO workflow_workspace_defaults(singleton,workspace_id) VALUES (1,?)')
        .run(id)
    } else this.storage.db.prepare('DELETE FROM workflow_workspace_defaults WHERE singleton=1').run()
    return { defaultId: id }
  }
  async draft(key: string, workspaceId?: string, pin?: string) {
    const host = this.provider
    const workspace = workspaceId || this.current() || ''
    if (!host?.available()) throw unavailable('DSH')
    if (!host.has(workspace, pin) || (pin && !workspace))
      throw new StudioError(409, 'SESSION_UNAVAILABLE', '请重新选择工作区或绑定会话。')
    if (pin) return pin
    for (const [id, entry] of this.drafts) if (entry.created < Date.now() - 86400000) this.drafts.delete(id)
    const existing = this.drafts.get(key)
    if (existing?.workspace === workspace) return existing.session
    const entry = { workspace, created: Date.now(), session: host.create(workspace) }
    this.drafts.set(key, entry)
    try {
      return await entry.session
    } catch {
      if (this.drafts.get(key) === entry) this.drafts.delete(key)
      throw new StudioError(503, 'SESSION_UNAVAILABLE', 'DSH 会话创建失败，请重试。')
    }
  }
  async designer(id: string, workflow: WorkflowDefinition, draftKey?: string) {
    if (!this.provider?.available()) throw unavailable('DSH')
    const draft = draftKey && this.drafts.get(draftKey)
    if (draftKey) this.drafts.delete(draftKey)
    return this.parent(id, workflow, new AbortController().signal, {
      draft: draft || undefined,
    })
  }
  async parent(
    id: string,
    workflow: WorkflowDefinition,
    signal: AbortSignal,
    designer?: { draft?: { workspace: string; session: Promise<string> } },
  ) {
    signal.throwIfAborted()
    const workspaceId = workflow.settings.workspaceId || this.current() || ''
    const pin = workflow.settings.sessionId
    if (!workspaceId) {
      if (pin) throw new WorkflowError('绑定会话需要指定工作区。', 'WORKSPACE_REQUIRED')
      if (!designer) return
    }
    const host = this.provider
    if (!host?.available() || !host.has(workspaceId))
      throw new WorkflowError('所选工作区不可用，请在工作流或全局设置中重新选择。', 'WORKSPACE_UNAVAILABLE')
    if (pin && !host.has(workspaceId, pin))
      throw new WorkflowError('已绑定的会话已归档、已移除或不属于指定工作区，请重新绑定。', 'SESSION_UNAVAILABLE')
    if (!this.storage.db.prepare('SELECT 1 FROM workflows WHERE id=?').get(id))
      throw new WorkflowError('自动绑定会话需要在完整工作流中执行。单节点测试请指定父会话。', 'WORKSPACE_REQUIRED')

    // Serialize creation across parallel branches and concurrently scheduled runs.
    // Only identity/activation is serialized; the actual node runs outside this lock.
    const key = JSON.stringify([id, workspaceId])
    const previous = this.queue.get(key)
    let release!: () => void
    const lock = new Promise<void>((done) => {
      release = done
    })
    this.queue.set(key, lock)
    try {
      await previous
      signal.throwIfAborted()
      if (pin) {
        if (!designer) await host.activate(workspaceId, pin)
        signal.throwIfAborted()
        return pin
      }
      const db = this.storage.db
      let row = db
        .prepare(
          'SELECT session_id, applied_title FROM workflow_workspace_sessions WHERE workflow_id=? AND workspace_id=?',
        )
        .get(id, workspaceId)
      if (row && !host.has(workspaceId, String(row.session_id))) row = undefined
      if (!row) {
        if (!host.has(workspaceId)) throw new Error('Workspace unavailable')
        const draft = designer?.draft
        const previousId =
          draft?.workspace === workspaceId ? await draft.session.catch(() => undefined) : undefined
        const sessionId =
          previousId && host.has(workspaceId, previousId) ? previousId : await host.create(workspaceId)
        // Persist before naming so an interrupted rename is retried, not a create.
        db.prepare(
          'INSERT OR REPLACE INTO workflow_workspace_sessions(workflow_id,workspace_id,session_id) VALUES (?,?,?)',
        ).run(id, workspaceId, sessionId)
        row = { session_id: sessionId, applied_title: null }
      }
      const sessionId = String(row.session_id)
      if (!designer) await host.activate(workspaceId, sessionId)
      const title = workflow.name.trim() || '未命名工作流'
      if (row.applied_title !== title) {
        await host.rename(sessionId, title)
        db.prepare(
          'UPDATE workflow_workspace_sessions SET applied_title=? WHERE workflow_id=? AND workspace_id=? AND session_id=?',
        ).run(title, id, workspaceId, sessionId)
      }
      signal.throwIfAborted()
      return sessionId
    } catch {
      signal.throwIfAborted()
      throw new WorkflowError(
        '无法创建或恢复工作流会话，请检查工作区、绑定会话及宿主连接。',
        'SESSION_UNAVAILABLE',
      )
    } finally {
      release()
      if (this.queue.get(key) === lock) this.queue.delete(key)
    }
  }
}

export function registerWorkspaceRoutes(app: FastifyInstance, services: StudioServices) {
  app.post('/api/dsh/designer-session', async (request, reply) => {
    if (!services.workspaces) throw unavailable('DSH')
    const input = parseInput(
      z.union([
        z.strictObject({ workflowId: z.string().uuid() }),
        z.strictObject({
          draftSessionKey: z.string().uuid(),
          workspaceId: z.string().min(1).max(256).optional(),
          sessionId: z.string().min(1).max(256).optional(),
        }),
      ]),
      request.body,
    )
    reply.header('cache-control', 'no-store')
    const sessionId =
      'workflowId' in input
        ? await services.workspaces.designer(
            input.workflowId,
            (await services.workflows.get(input.workflowId)).definition,
          )
        : await services.workspaces.draft(input.draftSessionKey, input.workspaceId, input.sessionId)
    return { sessionId }
  })
  app.get('/api/dsh/workspaces', async (request, reply) => {
    const { workflowId } = parseInput(z.object({ workflowId: z.string().uuid().optional() }), request.query)
    reply.header('cache-control', 'no-store')
    return (
      services.workspaces?.list(responseSignal(reply), workflowId) ?? {
        available: false,
        defaultId: null,
        items: [],
        automatic: {},
      }
    )
  })
  app.patch('/api/dsh/workspaces/default', async (request) => {
    if (!services.workspaces) throw unavailable('Workspace')
    const { workspaceId } = parseInput(
      z.strictObject({ workspaceId: z.string().trim().min(1).max(256).nullable() }),
      request.body,
    )
    return services.workspaces.setDefault(workspaceId)
  })
}
