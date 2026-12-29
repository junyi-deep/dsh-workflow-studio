import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { formatDuration, formatFullDate, prettyJson, stateLabels } from '@/lib/format'
import type { ExecutionLog, WorkflowRecord, WorkflowRun } from '@/lib/types'
import { redactDefinition } from '@/lib/workflow'
import { problem } from './editor'

export async function readLogs(id: string, current: ExecutionLog[], signal?: AbortSignal) {
  const logs = [...current]
  const limit = 500
  for (;;) {
    const after = logs.at(-1)?.id ?? 0
    const next = await api<ExecutionLog[]>('/runs/' + id + '/logs?after=' + after + '&limit=' + limit, { signal })
    if (next.length && next[0].id <= after) throw new Error('日志游标异常，请刷新后重试')
    logs.push(...next)
    if (next.length < limit) return logs
  }
}

export const terminal = (run: WorkflowRun) => ['SUCCESS', 'FAILED', 'CANCELLED'].includes(run.state)

type Snapshot = { id: string; run?: WorkflowRun; version?: WorkflowRecord; logs: ExecutionLog[]; error: string }
const empty: Snapshot = { id: '', logs: [], error: '' }

export function useExecution(id: string) {
  const [snapshot, setSnapshot] = useState(empty)
  const [revision, retry] = useState(0)

  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    const { signal } = controller
    let loading = false
    let again = false
    let timer: number | undefined
    let history: ExecutionLog[] = []
    let pinned: WorkflowRecord | undefined
    const request = (delay: number) => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void refresh(), delay)
    }
    async function refresh() {
      if (loading) {
        again = true
        return
      }
      loading = true
      let finished = false
      try {
        const result = await api<WorkflowRun>('/runs/' + id, { signal })
        if (!pinned) {
          const record = await api<WorkflowRecord>(
            '/workflows/' + result.workflowId + '/versions/' + result.workflowVersion,
            { signal },
          )
          if (signal.aborted) return
          if (record.version !== result.workflowVersion) throw new Error('找不到运行时的工作流版本')
          pinned = { ...record, definition: redactDefinition(record.definition) }
        }
        // Read after the run response, including the transition to a terminal state.
        history = await readLogs(id, history, signal)
        if (signal.aborted) return
        setSnapshot({ id, version: pinned, run: result, logs: history, error: '' })
        finished = terminal(result)
      } catch (cause) {
        if (!signal.aborted) setSnapshot({ ...empty, id, error: problem(cause) })
      } finally {
        loading = false
        if (!signal.aborted && !finished) {
          request(again ? 75 : 4500)
          again = false
        }
      }
    }
    const handler = (event: Event) => {
      if ((event as CustomEvent).detail?.runId !== id) return
      if (loading) again = true
      else request(80)
    }
    window.addEventListener('dsh:execution', handler)
    void refresh()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      window.removeEventListener('dsh:execution', handler)
    }
  }, [id, revision])
  return { ...(id === snapshot.id ? snapshot : empty), refresh: () => retry((value) => value + 1) }
}

export function markdown(run: WorkflowRun, workflow: WorkflowRecord, logs: ExecutionLog[]) {
  const code = (value: unknown) => {
    const json = prettyJson(value)
    const fence = '`'.repeat(Math.max(3, ...(json.match(/`+/g) ?? []).map((item) => item.length + 1)))
    return [fence + 'json', json, fence].join('\n')
  }
  return [
    '# ' + workflow.definition.name + ' · v' + run.workflowVersion,
    '',
    '- 执行 ' + run.id,
    '- 状态 ' + stateLabels[run.state],
    '- 创建时间 ' + formatFullDate(run.createdAt),
    '- 耗时 ' + formatDuration(run.durationMs),
    '',
    '## 执行数据',
    code({ input: run.input, output: run.output, error: run.error }),
    '',
    '## 节点',
    ...run.nodes.flatMap((node) => {
      const def = workflow.definition.nodes.find((item) => item.id === node.nodeId)
      return [
        '### ' + (def?.name ?? node.nodeId) + ' · 迭代 ' + node.iteration,
        stateLabels[node.state] + ' · ' + formatDuration(node.durationMs),
        code({ ...node, config: def?.config }),
      ]
    }),
    '',
    '## 执行日志',
    code(logs),
  ].join('\n')
}
