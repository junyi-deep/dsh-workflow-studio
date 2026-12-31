import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { CronExpressionParser } from 'cron-parser'
import { normalizeNodeType, type Storage, type WorkflowEngine } from '@dsh-workflow/core'
import type { WorkflowRecord } from '@dsh-workflow/shared'
import { notFound, StudioError } from './errors.js'
import type { Schedule, ScheduleCreateInput } from './types.js'

export function nextCronDate(expression: string, after: Date, timezone: string): Date {
  try {
    if (expression.trim().split(/\s+/).length !== 5 || !/^[\d*,\s/-]+$/.test(expression)) throw new Error()
    new Intl.DateTimeFormat('en', { timeZone: timezone })
    const end = new Date(after)
    end.setUTCFullYear(end.getUTCFullYear() + 8)
    return CronExpressionParser.parse(expression, { currentDate: after, tz: timezone, endDate: end })
      .next()
      .toDate()
  } catch {
    throw new StudioError(
      400,
      'INVALID_SCHEDULE',
      '请检查五段 Cron 表达式、日期和时区，未来八年内必须有匹配时间。',
    )
  }
}

export function checkVersion(workflow: WorkflowRecord, expected?: number): void {
  if (expected !== undefined && workflow.version !== expected) {
    throw new StudioError(409, 'VERSION_CONFLICT', '工作流已更改，请重新加载后确认。', {
      version: workflow.version,
    })
  }
}

export function selectEntry(workflow: WorkflowRecord, requested?: string): string | undefined {
  const triggers = workflow.definition.nodes.filter((node) => normalizeNodeType(node.type).endsWith('-trigger'))
  if (requested) {
    if (!triggers.some((node) => node.id === requested))
      throw new StudioError(400, 'INVALID_TRIGGER', '指定的触发节点不存在。')
    return requested
  }
  const manual = triggers.filter((node) => normalizeNodeType(node.type) === 'manual-trigger')
  if (manual.length === 1) return manual[0]!.id
  if (triggers.length > 1)
    throw new StudioError(400, 'AMBIGUOUS_TRIGGER', '工作流包含多个入口，请选择要启动的触发节点。')
  return triggers[0]?.id
}

export function checkTimerSource(workflow: WorkflowRecord, entry?: string) {
  const node = workflow.definition.nodes.find((n) => n.id === entry)
  if (node && ['schedule-trigger', 'interval-trigger'].includes(normalizeNodeType(node.type)))
    throw new StudioError(422, 'TIMER_CONFLICT', '该入口已有时间规则。请保留一种定时方式，或选择其他入口。')
}

type ScheduleConfig = Pick<
  Schedule,
  'workflowVersion' | 'timezone' | 'input' | 'lastRunAt' | 'lastError' | 'missedAt' | 'nextRunAt' | 'triggerNodeId'
> & { lastRunId?: string }

export class ScheduleManager {
  private readonly timer: NodeJS.Timeout
  constructor(
    private readonly storage: Storage,
    private readonly engine: WorkflowEngine,
    private readonly authorize: (workflow: WorkflowRecord, confirmed: boolean) => void,
  ) {
    // Old schedules did not identify an authorized version. Never resume these silently.
    storage.db.exec(`UPDATE workflow_schedules SET enabled=0 WHERE kind='cron'
      AND enabled=1 AND json_extract(config_json,'$.workflowVersion') IS NULL`)
    this.timer = setInterval(() => this.tick(), 1000)
    this.timer.unref()
  }

  list(): Schedule[] {
    return this.storage.db
      .prepare("SELECT * FROM workflow_schedules WHERE kind='cron' ORDER BY created_at")
      .all()
      .map((row) => {
        const config = JSON.parse(String(row.config_json)) as ScheduleConfig
        return {
          id: String(row.id),
          workflowId: String(row.workflow_id),
          cron: String(row.expression),
          enabled: Boolean(row.enabled),
          timezone: config.timezone ?? 'Asia/Shanghai',
          input: config.input,
          workflowVersion: config.workflowVersion,
          createdAt: String(row.created_at),
          updatedAt: String(row.updated_at),
          triggerNodeId: config.triggerNodeId,
          lastRunAt: config.lastRunAt ?? null,
          lastError: config.lastError ?? null,
          missedAt: config.missedAt ?? null,
          nextRunAt: row.enabled ? (config.nextRunAt ?? null) : null,
        }
      })
  }

  update(id: string, patch: Partial<ScheduleCreateInput>): Schedule {
    const original = this.list().find((s) => s.id === id)
    if (!original) throw notFound('Schedule', id)
    return this.save({ ...original, ...patch }, id)
  }

  save(input: ScheduleCreateInput, id: string = randomUUID()): Schedule {
    const workflow = this.storage.getWorkflow(input.workflowId)
    if (!workflow) throw notFound('Workflow', input.workflowId)
    checkVersion(workflow, input.expectedVersion)
    const now = new Date()
    const next = nextCronDate(input.cron, now, input.timezone)
    if (input.enabled) this.authorize(workflow, input.confirmRisk === true)
    const config: ScheduleConfig = {
      workflowVersion: workflow.version,
      timezone: input.timezone,
      input: input.input,
      triggerNodeId: selectEntry(workflow, input.triggerNodeId),
      nextRunAt: input.enabled ? next.toISOString() : null,
    }
    if (input.enabled) {
      const duplicate = this.list().find(
        (item) =>
          item.id !== id &&
          item.enabled &&
          item.workflowId === workflow.id &&
          item.triggerNodeId === config.triggerNodeId &&
          item.timezone === input.timezone &&
          item.cron.trim().replace(/\s+/g, ' ') === input.cron.trim().replace(/\s+/g, ' ') &&
          isDeepStrictEqual(item.input ?? null, input.input ?? null),
      )
      if (duplicate)
        throw new StudioError(422, 'DUPLICATE_SCHEDULE', '此入口已有相同时间和输入的计划，请编辑已有计划。')
      if (
        this.storage.db
          .prepare("SELECT 1 FROM workflow_triggers WHERE id=? AND enabled=1 AND kind='activation'")
          .get(workflow.id)
      )
        checkTimerSource(workflow, config.triggerNodeId)
    }
    const latest = this.storage.db
      .prepare('SELECT config_json FROM workflow_schedules WHERE id=? AND workflow_id=?')
      .get(id, workflow.id)
    if (latest) {
      const previous = JSON.parse(String(latest.config_json)) as ScheduleConfig
      config.lastRunAt = previous.lastRunAt
      config.lastRunId = previous.lastRunId
      config.missedAt = previous.missedAt
    }
    this.storage.db
      .prepare(
        `INSERT INTO workflow_schedules(id,workflow_id,kind,expression,enabled,config_json,created_at,updated_at)
      VALUES(?,?,'cron',?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET workflow_id=excluded.workflow_id,
      expression=excluded.expression,enabled=excluded.enabled,config_json=excluded.config_json,updated_at=excluded.updated_at`,
      )
      .run(
        id,
        workflow.id,
        input.cron,
        Number(input.enabled),
        JSON.stringify(config),
        now.toISOString(),
        now.toISOString(),
      )
    return this.list().find((s) => s.id === id)!
  }

  delete(id: string): void {
    if (!this.storage.db.prepare("DELETE FROM workflow_schedules WHERE id=? AND kind='cron'").run(id).changes)
      throw notFound('Schedule', id)
  }

  tick(now = new Date()): void {
    const due = this.storage.db
      .prepare(
        `SELECT id, workflow_id, expression, config_json FROM workflow_schedules
      WHERE kind='cron' AND enabled=1 AND json_extract(config_json,'$.nextRunAt')<=?`,
      )
      .all(now.toISOString())
    for (const row of due) {
      let config = JSON.parse(String(row.config_json)) as ScheduleConfig
      const scheduled = config.nextRunAt!
      const persist = (enabled: boolean) =>
        this.storage.db
          .prepare('UPDATE workflow_schedules SET enabled=?, config_json=?, updated_at=? WHERE id=?')
          .run(Number(enabled), JSON.stringify(config), now.toISOString(), row.id!)
      let enabled = true
      try {
        const workflow = this.storage.getWorkflow(String(row.workflow_id))
        if (!workflow || workflow.version !== config.workflowVersion)
          throw new StudioError(409, 'VERSION_CONFLICT', '工作流已更改，请重新启用。')
        const expression = String(row.expression)
        config.nextRunAt = nextCronDate(expression, now, config.timezone).toISOString()
        const running =
          config.lastRunId &&
          this.storage.db
            .prepare("SELECT 1 FROM workflow_runs WHERE id=? AND state NOT IN ('SUCCESS','FAILED','CANCELLED')")
            .get(config.lastRunId)
        // Do not silently replay side effects from old, missed slots after downtime.
        if (running || now.getTime() - Date.parse(scheduled) >= 60_000) {
          config.missedAt = scheduled
          config.lastError = running
            ? '上一次执行仍在进行，已跳过本次计划。'
            : '服务未在计划时间运行，已记录漏跑。'
        } else {
          this.authorize(workflow, true)
          const run = this.storage.transaction(() => {
            const queued = this.storage.createRun(workflow.id, config.input ?? null, {
              idempotencyKey: 'schedule:' + row.id + ':' + scheduled,
              triggerNodeId: config.triggerNodeId,
              version: config.workflowVersion,
            })
            config.lastRunAt = now.toISOString()
            config.lastRunId = queued.id
            config.lastError = null
            persist(true)
            return queued
          })
          // Recovery also picks up committed QUEUED runs after a restart.
          if (run.state === 'QUEUED') void this.engine.resumeRun(run.id)
          continue
        }
      } catch (error) {
        if (!(error instanceof StudioError)) {
          // The queue write rolled back. Do not advance the slot or retain a phantom run ID.
          config = JSON.parse(String(row.config_json)) as ScheduleConfig
        }
        enabled = false
        config.missedAt = scheduled
        config.lastError = error instanceof StudioError ? error.message : '启动失败，请检查工作流后重新启用。'
      }
      persist(enabled)
    }
  }

  close(): void {
    clearInterval(this.timer)
  }
}
