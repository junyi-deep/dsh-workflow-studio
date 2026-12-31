import { watch, type FSWatcher } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { normalizeNodeType, resolveConfinedPath, type Storage, type WorkflowEngine } from '@dsh-workflow/core'
import type { WorkflowNode, WorkflowRecord } from '@dsh-workflow/shared'
import { nextCronDate } from './schedules.js'
import { notFound, StudioError } from './errors.js'

interface Subscription {
  workflow: WorkflowRecord
  node: WorkflowNode
  type: string
  timer?: NodeJS.Timeout
  watcher?: FSWatcher
  reconcileFile?: () => Promise<void>
  nextAt?: Date
  lastSkippedRun?: string
}

export class TriggerManager {
  private readonly subscriptions = new Map<string, Subscription>()
  private readonly clock: NodeJS.Timeout
  private disposed = false
  onSubscriptionsChanged?: () => void

  constructor(
    private readonly storage: Storage,
    private readonly engine: WorkflowEngine,
    private readonly dataDirectory: string,
  ) {
    this.clock = setInterval(() => this.tick(), 1000)
    this.clock.unref()
  }

  enabled(workflow: WorkflowRecord): boolean {
    return Boolean(
      this.storage.db
        .prepare(
          `SELECT 1 FROM workflow_triggers WHERE id=? AND kind='activation' AND enabled=1
      AND json_extract(config_json,'$.version')=?`,
        )
        .get(workflow.id, workflow.version),
    )
  }

  async activate(workflow: WorkflowRecord, enabled: boolean): Promise<void> {
    const now = new Date().toISOString()
    this.storage.db
      .prepare(
        `INSERT INTO workflow_triggers(id,workflow_id,kind,enabled,config_json,created_at,updated_at)
      VALUES(?,?,'activation',?,?,?,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,
      config_json=excluded.config_json,updated_at=excluded.updated_at`,
      )
      .run(workflow.id, workflow.id, Number(enabled), JSON.stringify({ version: workflow.version }), now, now)
    await this.refresh()
    if (enabled && !this.enabled(workflow))
      throw new StudioError(400, 'TRIGGER_UNAVAILABLE', '无法启用触发器，请检查文件路径和配置。')
  }

  eventNames(): string[] {
    return [
      ...new Set(
        [...this.subscriptions.values()]
          .filter((item) => item.type === 'event-trigger')
          .map((item) => String(item.node.config.event ?? '').trim())
          .filter(Boolean),
      ),
    ].sort()
  }

  private release(key: string): void {
    const sub = this.subscriptions.get(key)
    if (!sub) return
    clearTimeout(sub.timer)
    sub.watcher?.close()
    this.subscriptions.delete(key)
  }

  private disable(workflow: WorkflowRecord): void {
    if (this.disposed || !this.enabled(workflow)) return
    this.storage.db
      .prepare("UPDATE workflow_triggers SET enabled=0 WHERE id=? AND kind='activation'")
      .run(workflow.id)
    for (const [key, sub] of this.subscriptions) if (sub.workflow.id === workflow.id) this.release(key)
    this.onSubscriptionsChanged?.()
  }

  async refresh(): Promise<void> {
    if (this.disposed) return
    const rows = this.storage.db
      .prepare(
        `SELECT t.id FROM workflow_triggers t JOIN workflows w ON w.id=t.workflow_id
      WHERE t.kind='activation' AND t.enabled=1 AND json_extract(t.config_json,'$.version')=w.version`,
      )
      .all()
    const wanted = new Map<string, Subscription>()
    for (const row of rows) {
      const workflow = this.storage.getWorkflow(String(row.id))!
      for (const node of workflow.definition.nodes) {
        const type = normalizeNodeType(node.type)
        if (type.endsWith('-trigger') && type !== 'manual-trigger') {
          wanted.set([workflow.id, workflow.version, node.id].join(':'), { workflow, node, type })
        }
      }
    }
    for (const key of this.subscriptions.keys()) if (!wanted.has(key)) this.release(key)
    const pending: Promise<void>[] = []
    for (const [key, sub] of wanted) {
      if (this.subscriptions.has(key) || !this.enabled(sub.workflow)) continue
      this.subscriptions.set(key, sub)
      pending.push(
        this.subscribe(key, sub).catch(() => {
          if (this.subscriptions.get(key) === sub) this.disable(sub.workflow)
        }),
      )
    }
    await Promise.all(pending)
    if (!this.disposed) this.onSubscriptionsChanged?.()
  }

  private async subscribe(key: string, sub: Subscription): Promise<void> {
    const { node, workflow, type } = sub
    if (type === 'schedule-trigger') {
      sub.nextAt = nextCronDate(
        String(node.config.cron),
        new Date(),
        String(node.config.timezone ?? workflow.definition.settings.timezone),
      )
    } else if (type === 'interval-trigger') {
      const intervalMs = Number(node.config.intervalMs ?? node.config.ms ?? 60_000)
      if (!Number.isFinite(intervalMs) || intervalMs < 1000 || intervalMs > 86_400_000)
        throw new Error('Invalid interval')
      sub.timer = setInterval(() => {
        const triggeredAt = new Date().toISOString()
        this.fire(sub, { triggeredAt, intervalMs }, 'interval:' + key + ':' + triggeredAt)
      }, intervalMs)
      sub.timer.unref()
    } else if (type === 'file-trigger') {
      const requested = String(node.config.path ?? '')
      const filename = await resolveConfinedPath(this.dataDirectory, requested)
      let previous = await lstat(filename)
      if (this.subscriptions.get(key) !== sub) return
      const read = async () => {
        const info = await lstat(filename).catch(() => null)
        if (!info || info.isSymbolicLink() || this.subscriptions.get(key) !== sub) return null
        return info
      }
      const changedSinceLastRun = (info: typeof previous) =>
        previous.ino !== info.ino ||
        previous.mtimeMs !== info.mtimeMs ||
        previous.ctimeMs !== info.ctimeMs ||
        previous.size !== info.size
      const schedule = (eventType: string, name: string | null) => {
        clearTimeout(sub.timer)
        const timer = setTimeout(
          async () => {
            const info = await read()
            if (sub.timer !== timer) return
            sub.timer = undefined
            if (!info || (previous.isFile() && !changedSinceLastRun(info))) return
            previous = info
            this.fire(sub, {
              eventType,
              path: requested,
              filename: name,
              size: info.size,
              modifiedAt: info.mtime.toISOString(),
            })
          },
          Math.max(50, Math.min(5000, Number(node.config.debounceMs ?? 250))),
        )
        sub.timer = timer
        timer.unref()
      }
      sub.watcher = watch(filename, { persistent: false }, (eventType, changed) => {
        schedule(eventType, changed?.toString() ?? null)
      })
      // Native watches can miss fast writes on macOS or stay attached to a
      // replaced inode. Reconcile regular files on the existing clock and
      // debounce through the same path so a late event cannot start a second run.
      if (previous.isFile())
        sub.reconcileFile = async () => {
          if (sub.timer) return
          const info = await read()
          if (info && !sub.timer && changedSinceLastRun(info)) schedule('change', basename(filename))
        }
      sub.watcher.on('error', () => this.disable(workflow))
    }
  }

  tick(now = new Date()): void {
    for (const sub of this.subscriptions.values()) {
      if (sub.reconcileFile) void sub.reconcileFile()
      if (!sub.nextAt || sub.nextAt > now) continue
      const { node, workflow } = sub
      const cron = String(node.config.cron)
      const timezone = String(node.config.timezone ?? workflow.definition.settings.timezone)
      const scheduled = sub.nextAt.toISOString()
      try {
        sub.nextAt = nextCronDate(cron, now, timezone)
      } catch {
        this.disable(workflow)
        continue
      }
      this.fire(sub, { triggeredAt: now.toISOString(), cron, timezone }, 'schedule:' + node.id + ':' + scheduled)
    }
  }

  emitEvent(eventName: string, payload: unknown): number {
    let count = 0
    for (const sub of this.subscriptions.values()) {
      if (sub.type === 'event-trigger' && String(sub.node.config.event).trim() === eventName) {
        if (this.fire(sub, { event: eventName, payload, triggeredAt: new Date().toISOString() })) count++
      }
    }
    return count
  }

  webhook(workflowId: string, payload: unknown, idempotencyKey?: string, nodeId?: string) {
    const workflow = this.storage.getWorkflow(workflowId)
    if (!workflow) throw notFound('Workflow', workflowId)
    if (!this.enabled(workflow)) throw new StudioError(409, 'TRIGGER_DISABLED', '请先启用当前版本的自动触发。')
    const matches = workflow.definition.nodes.filter(
      (node) => normalizeNodeType(node.type) === 'webhook-trigger' && (!nodeId || node.id === nodeId),
    )
    if (matches.length !== 1) throw new StudioError(400, 'INVALID_WEBHOOK', '请指定唯一的 Webhook 触发节点。')
    return this.engine.startRun(workflowId, payload, {
      version: workflow.version,
      triggerNodeId: matches[0]!.id,
      idempotencyKey,
    })
  }

  private fire(sub: Subscription, input: unknown, idempotencyKey?: string) {
    const { workflow, node } = sub
    if (this.disposed || !this.enabled(workflow)) return
    try {
      if (sub.type === 'schedule-trigger' || sub.type === 'interval-trigger') {
        const previous = this.storage.db
          .prepare(
            `SELECT id FROM workflow_runs WHERE workflow_id=? AND trigger_node_id=?
          AND state IN ('CREATED','QUEUED','RUNNING','PAUSED','WAITING')
          AND (idempotency_key LIKE 'schedule:%' OR idempotency_key LIKE 'interval:%') LIMIT 1`,
          )
          .get(workflow.id, node.id)
        if (previous) {
          // Long waits can span thousands of ticks. Log once per active run.
          if (sub.lastSkippedRun !== previous.id) {
            sub.lastSkippedRun = String(previous.id)
            this.storage.log(sub.lastSkippedRun, 'info', '本次运行尚未结束，已跳过同一入口的后续定时触发。')
          }
          return
        }
      }
      return this.engine.startRun(workflow.id, input, {
        version: workflow.version,
        triggerNodeId: node.id,
        idempotencyKey,
      })
    } catch {
      this.disable(workflow)
    }
  }

  close(): void {
    this.disposed = true
    clearInterval(this.clock)
    for (const key of this.subscriptions.keys()) this.release(key)
  }
}

export const defaultTriggerDataDirectory = (database: string) =>
  database === ':memory:' ? resolve(process.cwd(), '.data', 'triggers') : resolve(database, '..', 'triggers')
