import type { ExecutionState, NodeRunState, WorkflowDefinition } from './types'

export const stateLabels: Record<ExecutionState | NodeRunState, string> = {
  CREATED: '已创建',
  QUEUED: '排队中',
  RUNNING: '运行中',
  PAUSED: '已暂停',
  WAITING: '等待中',
  SUCCESS: '成功',
  FAILED: '失败',
  CANCELLED: '已取消',
  PENDING: '待执行',
  READY: '就绪',
  SKIPPED: '已跳过',
  RETRYING: '重试中',
}

export function formatDate(value: string | null | undefined) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: localStorage.getItem('studio:timezone') || undefined,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

export function formatFullDate(value: string | null | undefined) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: localStorage.getItem('studio:timezone') || undefined,
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(date)
}

export function formatDuration(ms: number | null | undefined) {
  if (ms == null) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

export function prettyJson(value: unknown) {
  if (value == null) return '暂无数据'
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function emptyDefinition(name = '未命名工作流'): WorkflowDefinition {
  const defaults = {
    timeoutMs: 30000,
    retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' },
    onError: 'fail',
    risk: 'low',
  } as const
  return {
    schemaVersion: '1.0' as const,
    name,
    description: '',
    tags: [],
    category: 'general',
    favorite: false,
    nodes: [
      { ...defaults, id: 'start', type: 'manual-trigger', name: '开始', position: { x: 84, y: 120 }, config: {} },
      { ...defaults, id: 'end', type: 'end', name: '结束', position: { x: 564, y: 120 }, config: {} },
    ],
    edges: [{ id: 'start_end', source: 'start', target: 'end' }],
    settings: {
      maxConcurrency: 4,
      maxExecutionMs: 3_600_000,
      maxLoopIterations: 1000,
      maxSubworkflowDepth: 5,
      timezone: 'Asia/Shanghai',
    },
  }
}
