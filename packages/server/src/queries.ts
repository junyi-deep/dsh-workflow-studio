import { normalizeNodeType, type Storage } from '@dsh-workflow/core'
import type { ExecutionLog, WorkflowRecord } from '@dsh-workflow/shared'
import { StudioError, notFound } from './errors.js'
import type { RunListQuery, RunLogQuery, WorkflowListQuery, WorkflowReference } from './types.js'

const active = "state NOT IN ('SUCCESS','FAILED','CANCELLED')"
const sorts = {
  name: 'name COLLATE NOCASE',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  lastRunAt: 'last_run_at',
  runCount: 'run_count',
}

function selectPage<T>(
  storage: Storage,
  table: 'workflows' | 'workflow_runs',
  conditions: string[],
  values: (string | number)[],
  order: string,
  { page, pageSize }: { page: number; pageSize: number },
  read: (id: string) => T,
) {
  const from = ' FROM ' + table + (conditions.length ? ' WHERE ' + conditions.join(' AND ') : '')
  const total = Number(storage.db.prepare('SELECT count(*) AS total' + from).get(...values)!.total)
  const ids = storage.db
    .prepare('SELECT id' + from + ' ORDER BY ' + order + ', rowid DESC LIMIT ? OFFSET ?')
    .all(...values, pageSize, (page - 1) * pageSize)
  return { items: ids.map((row) => read(String(row.id))), total, page, pageSize }
}

export function listWorkflows(storage: Storage, query: WorkflowListQuery, read: (id: string) => WorkflowRecord) {
  const where: string[] = []
  const values: (string | number)[] = []
  if (query.search) {
    where.push(`instr(lower(name || ' ' || json_extract(definition_json,'$.description') || ' ' ||
      json_extract(definition_json,'$.tags')), lower(?)) > 0`)
    values.push(query.search)
  }
  if (query.favorite !== undefined) {
    where.push("json_extract(definition_json,'$.favorite')=?")
    values.push(Number(query.favorite))
  }
  if (query.category) {
    const path = "coalesce(nullif(json_extract(definition_json,'$.category'),''),'general')"
    where.push(query.recursive ? `(${path}=? OR instr(${path},?)=1)` : path + '=?')
    values.push(query.category)
    if (query.recursive) values.push(query.category + '/')
  }
  for (const tag of query.tags ?? []) {
    where.push("EXISTS (SELECT 1 FROM json_each(definition_json,'$.tags') WHERE value=?)")
    values.push(tag)
  }
  return selectPage(
    storage,
    'workflows',
    where,
    values,
    sorts[query.sort] + (query.order === 'asc' ? ' ASC' : ' DESC'),
    query,
    read,
  )
}

export function listRuns(storage: Storage, query: RunListQuery) {
  const where: string[] = []
  const values: string[] = []
  if (query.workflowId) {
    where.push('workflow_id=?')
    values.push(query.workflowId)
  }
  if (query.batchId) {
    where.push('batch_id=?')
    values.push(query.batchId)
  }
  if (query.state) {
    where.push('state=?')
    values.push(query.state)
  }
  if (query.active !== undefined) where.push(query.active ? active : 'NOT (' + active + ')')
  if (query.search) {
    where.push(
      `(instr(lower(id),lower(?)) OR EXISTS (SELECT 1 FROM workflows w WHERE w.id=workflow_runs.workflow_id AND instr(lower(w.name),lower(?))))`,
    )
    values.push(query.search, query.search)
  }
  const name = storage.db.prepare('SELECT name FROM workflows WHERE id=?')
  return selectPage(storage, 'workflow_runs', where, values, 'created_at DESC', query, (id) => {
    const run = storage.getRun(id, false)!
    return { ...run, workflowName: name.get(run.workflowId)?.name }
  })
}

export function listLogs(storage: Storage, id: string, query: RunLogQuery): ExecutionLog[] {
  if (!storage.db.prepare('SELECT 1 FROM workflow_runs WHERE id=?').get(id)) throw notFound('Run', id)
  const rows = storage.db
    .prepare('SELECT * FROM execution_logs WHERE run_id=? AND id>? ORDER BY id LIMIT ?')
    .all(id, query.after ?? 0, query.limit)
  return rows.map((row) => ({
    id: Number(row.id),
    runId: id,
    nodeRunId: row.node_run_id ? String(row.node_run_id) : null,
    level: String(row.level) as ExecutionLog['level'],
    message: String(row.message),
    data: row.data_json ? JSON.parse(String(row.data_json)) : undefined,
    createdAt: String(row.created_at),
  }))
}

export function references(storage: Storage, id: string, kind: 'workflow' | 'credential'): WorkflowReference[] {
  const key = kind === 'workflow' ? 'workflowId' : 'credentialId'
  // Include older versions while an execution is active, but allow deleting unused historical references.
  const rows = storage.db
    .prepare(
      `SELECT DISTINCT w.id,w.name,n.value FROM workflows w
    JOIN workflow_versions v ON v.workflow_id=w.id, json_each(v.definition_json,'$.nodes') n
    WHERE (v.version=w.version OR EXISTS (SELECT 1 FROM workflow_runs r WHERE r.workflow_id=w.id AND r.workflow_version=v.version AND ${active}))
    AND (json_extract(n.value,'$.config.${key}')=?
      OR (json_extract(n.value,'$.type')='browser-script' AND EXISTS (
        SELECT 1 FROM json_each(n.value,'$.config.bindings') b
        WHERE b.type='object' AND json_extract(b.value,'$.credentialId')=?
      )))`,
    )
    .all(id, kind === 'credential' ? id : null)
  const found = new Map<string, WorkflowReference>()
  for (const row of rows) {
    if (kind === 'workflow' && normalizeNodeType(JSON.parse(String(row.value)).type) !== 'subworkflow') continue
    found.set(String(row.id), { id: String(row.id), name: String(row.name) })
  }
  return [...found.values()]
}

export function impact(storage: Storage, id: string) {
  if (!storage.getWorkflow(id)) throw notFound('Workflow', id)
  const aggregate = storage.db
    .prepare(
      `SELECT
    (SELECT count(*) FROM workflow_versions WHERE workflow_id=?) versions,
    (SELECT count(*) FROM workflow_runs WHERE workflow_id=?) runs,
    (SELECT count(*) FROM workflow_schedules WHERE workflow_id=?) schedules`,
    )
    .get(id, id, id)!
  return {
    versions: Number(aggregate.versions),
    runs: Number(aggregate.runs),
    schedules: Number(aggregate.schedules),
    references: references(storage, id, 'workflow'),
  }
}

// Binary search actual local midnight; offset transitions need not be whole hours or 24 hours apart.
export function dayRange(now: Date, timezone: string): [string, string] {
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat('sv-SE', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
  } catch {
    throw new StudioError(400, 'INVALID_TIMEZONE', '时区无效。')
  }
  const today = formatter.format(now)
  const boundary = (end: boolean) => {
    let left = now.getTime() - 36 * 3600000,
      right = now.getTime() + 36 * 3600000
    while (left < right) {
      const middle = Math.floor((left + right) / 2)
      const day = formatter.format(middle)
      if (day < today || (end && day === today)) left = middle + 1
      else right = middle
    }
    return new Date(left).toISOString()
  }
  return [boundary(false), boundary(true)]
}

export function stats(storage: Storage, timezone = 'Asia/Shanghai') {
  const [start, end] = dayRange(new Date(), timezone)
  const counts = storage.db.prepare(
    `SELECT count(*) total, count(*) FILTER (WHERE state='FAILED') failed, count(*) FILTER (WHERE state='SUCCESS') success FROM workflow_runs WHERE created_at >= ? AND created_at < ?`,
  )
  const day = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const trend = []
  let period = [start, end]
  for (let i = 0; i < 7; i++) {
    const [from, to] = period as [string, string]
    const totals = counts.get(from, to)!
    trend.unshift({
      date: day.format(new Date(from)).slice(5),
      total: Number(totals.total),
      success: Number(totals.success),
      failed: Number(totals.failed),
    })
    period = dayRange(new Date(Date.parse(from) - 1), timezone)
  }
  const row = storage.db
    .prepare(
      `SELECT
    (SELECT count(*) FROM workflows) workflows,
    (SELECT count(*) FROM workflow_schedules WHERE enabled=1) schedules,
    count(*) FILTER (WHERE ${active}) running,
    count(*) FILTER (WHERE state='SUCCESS') success,
    count(*) FILTER (WHERE state='FAILED') failed,
    count(*) FILTER (WHERE created_at >= ? AND created_at < ?) today,
    avg(duration_ms) FILTER (WHERE state IN ('SUCCESS','FAILED')) duration FROM workflow_runs`,
    )
    .get(start, end)!
  const success = Number(row.success),
    failed = Number(row.failed)
  return {
    trend,
    workflows: Number(row.workflows),
    running: Number(row.running),
    success,
    failed,
    timezone,
    todayRuns: Number(row.today),
    averageDurationMs: Number(row.duration),
    successRate: success + failed ? (100 * success) / (success + failed) : 0,
    schedules: Number(row.schedules),
    recentRuns: listRuns(storage, { page: 1, pageSize: 10 }).items,
  }
}
