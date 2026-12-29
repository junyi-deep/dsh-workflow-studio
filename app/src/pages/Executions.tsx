import { HelpTip } from '@/components/context-help'
import { ChoiceSelect } from '@/components/choice-select'
import { useState, useRef, useLayoutEffect } from 'react'
import { Link, useLocation, useSearchParams, useNavigate } from 'react-router'
import { ChevronRight, Copy, Layers, Pause, Play, Plus, RefreshCw, RotateCcw, Square, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { Input } from '@/components/ui/input'
import { StatusBadge } from '@/components/status-badge'
import { Confirmation, Pager, WorkflowSelect } from '@/components/collection'
import { EmptyState, ErrorState, PageLoading } from '@/components/page-state'
import { batchAction, api, apiPage, apiAll, post } from '@/lib/api'
import { formatDate, formatDuration, stateLabels } from '@/lib/format'
import { inputText, runRisks } from '@/lib/workflow'
import { useApiData, useLive } from '@/hooks/use-api'
import type { WorkflowRecord, WorkflowRun, ExecutionState } from '@/lib/types'

const states: ExecutionState[] = [
  'CREATED',
  'QUEUED',
  'RUNNING',
  'PAUSED',
  'WAITING',
  'SUCCESS',
  'FAILED',
  'CANCELLED',
]
const active = (state: ExecutionState) => !['SUCCESS', 'FAILED', 'CANCELLED'].includes(state)
const size = 15
function newRow(w?: WorkflowRecord) {
  const triggers = w?.definition.nodes.filter((n) => n.type.endsWith('-trigger')) ?? []
  return {
    key: crypto.randomUUID(),
    workflowId: w?.id ?? '',
    triggerNodeId: triggers.find((n) => n.type === 'manual-trigger')?.id ?? triggers[0]?.id,
    input: inputText(w?.definition),
    priority: 0,
    timeoutMs: w?.definition.settings.maxExecutionMs ?? 3600000,
  }
}
type Row = ReturnType<typeof newRow>
type Submitted = {
  batchId: string
  summary: { accepted: number; failed: number }
  items: { index: number; status: 'accepted' | 'failed'; run?: WorkflowRun; error?: { message: string } }[]
}
function BatchDialog({
  records,
  ids,
  close,
  view,
}: {
  records: WorkflowRecord[]
  ids: string[]
  close: () => void
  view: (batch: string) => void
}) {
  const lookup = (id: string) => records.find((w) => w.id === id)
  const [rows, setRows] = useState(() => (ids.length ? ids.map((id) => newRow(lookup(id))) : [newRow(records[0])]))
  const [concurrency, setLimit] = useState(4)
  const [error, setError] = useState('')
  const [result, setResult] = useState<Submitted>()
  const [busy, setBusy] = useState(false)
  const [confirmed, confirm] = useState(false)
  const risks = [
    ...new Set(
      rows.flatMap((r) => {
        const w = lookup(r.workflowId)
        return w ? (w.risks ?? runRisks(w.definition)) : []
      }),
    ),
  ]
  function patch(i: number, value: Partial<Row>) {
    setRows(rows.map((r, index) => (i === index ? { ...r, ...value } : r)))
    confirm(false)
  }
  async function submit() {
    setError('')
    setBusy(true)
    try {
      const items = rows.map((row, index) => {
        const w = lookup(row.workflowId)
        if (!w) throw new Error('第 ' + (index + 1) + ' 项需要选择工作流')
        try {
          return {
            workflowId: w.id,
            expectedVersion: w.version,
            triggerNodeId: row.triggerNodeId,
            input: JSON.parse(row.input),
            priority: row.priority,
            timeoutMs: row.timeoutMs,
          }
        } catch {
          throw new Error('第 ' + (index + 1) + ' 项输入不是有效的 JSON')
        }
      })
      setResult(await post<Submitted>('/runs/batch', { items, concurrency, confirmRisk: confirmed }))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>批量运行</DialogTitle>
          <DialogDescription>同一工作流可添加多次。优先级越高越先执行，提交后可按批次查看结果。</DialogDescription>
        </DialogHeader>
        {result ? (
          <>
            <p className="notice">
              已接收 {result.summary.accepted} 项，提交失败 {result.summary.failed} 项。执行结果以执行中心为准。
            </p>
            <div className="studio-block">
              {result.items.map((r) => (
                <div className="toolbar" key={r.index}>
                  <strong>
                    #{r.index + 1} {lookup(rows[r.index].workflowId)?.definition.name}
                  </strong>
                  {r.run ? (
                    <Link className="text-link" to={'/executions/' + r.run.id}>
                      已接收 · 查看进度
                    </Link>
                  ) : (
                    <span className="text-destructive">{r.error?.message}</span>
                  )}
                </div>
              ))}
            </div>
            <div className="form-actions">
              {result.summary.failed > 0 && (
                <Button
                  variant="outline"
                  onClick={() => {
                    setRows(result.items.filter((r) => r.status === 'failed').map((r) => rows[r.index]))
                    setResult(undefined)
                    confirm(false)
                  }}
                >
                  <RotateCcw />
                  修改并重试失败项
                </Button>
              )}
              {result.summary.accepted > 0 && <Button onClick={() => view(result.batchId)}>查看批次</Button>}
            </div>
          </>
        ) : (
          <form
            className="studio-block"
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <div className="toolbar justify-between">
              <label className="toolbar">
                并发上限
                <Input
                  type="number"
                  className="w-20"
                  value={concurrency}
                  min={1}
                  max={20}
                  required
                  onChange={(e) => setLimit(Number(e.target.value))}
                />
              </label>
              <span className="muted">{rows.length} / 500 项</span>
            </div>
            <div className="batch-rows">
              {rows.map((r, i) => {
                const triggers =
                  lookup(r.workflowId)?.definition.nodes.filter((n) => n.type.endsWith('-trigger')) ?? []
                return (
                  <div className="studio-block batch-row" key={r.key}>
                    <div className="toolbar">
                      <strong>#{i + 1}</strong>
                      <div className="flex-1 min-w-0">
                        <WorkflowSelect
                          value={r.workflowId}
                          records={records}
                          change={(id) => patch(i, newRow(lookup(id)))}
                          placeholder="请选择工作流"
                          label={'第 ' + (i + 1) + ' 项工作流'}
                        />
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="复制此项"
                        disabled={rows.length >= 500}
                        onClick={() => setRows([...rows, { ...r, key: crypto.randomUUID() }])}
                      >
                        <Copy />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="移除此项"
                        disabled={rows.length === 1}
                        onClick={() => setRows(rows.filter((row) => row.key !== r.key))}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                    <div className="form-grid">
                      {triggers.length > 1 && (
                        <label className="field">
                          触发入口
                          <ChoiceSelect
                            value={r.triggerNodeId}
                            aria-label="触发入口"
                            onValueChange={(nextValue) => patch(i, { triggerNodeId: nextValue })}
                          >
                            {triggers.map((t) => (
                              <option key={t.id} value={t.id}>
                                {t.name}
                              </option>
                            ))}
                          </ChoiceSelect>
                        </label>
                      )}
                      <label className="field">
                        优先级
                        <Input
                          required
                          type="number"
                          min={-100}
                          max={100}
                          value={r.priority}
                          onChange={(e) => patch(i, { priority: +e.target.value })}
                        />
                      </label>
                      <label className="field">
                        超时（毫秒）
                        <Input
                          required
                          type="number"
                          min={1}
                          max={86400000}
                          value={r.timeoutMs}
                          onChange={(e) => patch(i, { timeoutMs: +e.target.value })}
                        />
                      </label>
                    </div>
                    <label className="field">
                      输入 JSON
                      <Textarea
                        spellCheck={false}
                        className="font-mono max-h-40"
                        value={r.input}
                        onChange={(e) => patch(i, { input: e.target.value })}
                      />
                    </label>
                  </div>
                )
              })}
            </div>
            {risks.length > 0 && (
              <label className="notice">
                <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />{' '}
                我已核对并允许执行以下操作。{risks.join('、')}
              </label>
            )}
            {error && (
              <p role="alert" className="notice problem">
                {error}
              </p>
            )}
            <div className="toolbar justify-between">
              <Button
                type="button"
                variant="outline"
                disabled={rows.length >= 500}
                onClick={() => {
                  setRows([...rows, newRow(records[0])])
                  confirm(false)
                }}
              >
                <Plus />
                添加一项
              </Button>
              <Button disabled={busy || !rows.length || rows.length > 500 || (risks.length > 0 && !confirmed)}>
                <Play />
                提交批次
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

export default function Executions() {
  const [params, set] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const [initial] = useState<string[]>(() => location.state?.batch ?? [])
  const [batch, setBatch] = useState(initial.length > 0)
  const [selected, select] = useState<Record<string, ExecutionState>>({})
  const [action, setAction] = useState<{ ids: string[]; action: 'cancel' | 'retry' }>()
  const [message, setMessage] = useState('')
  const [page, go] = useState(1)
  const query = params.toString()
  const queryRef = useRef(params)
  useLayoutEffect(() => {
    queryRef.current = params
  }, [params])
  function filter(next: URLSearchParams) {
    queryRef.current = next
    set(next, { replace: true })
    go(1)
  }
  function patch(key: string, value: string) {
    const next = new URLSearchParams(queryRef.current)
    if (value) next.set(key, value)
    else next.delete(key)
    if (key === 'state') next.delete('active')
    filter(next)
  }
  const workflows = useApiData<WorkflowRecord[]>(() => api('/workflows'))
  const list = useApiData(() => apiPage<WorkflowRun>('/runs?' + query, page, size), [page, query])
  useLive(list.refresh)
  const items = list.data?.items ?? []
  const chosen = Object.keys(selected)
  const all = items.length > 0 && items.every((r) => selected[r.id])
  const refresh = () => void list.refresh(true)
  const endBatch = () => {
    setBatch(false)
    if (location.state?.batch) navigate(location.pathname + location.search, { replace: true, state: null })
    refresh()
  }
  async function group(kind: 'retry' | 'cancel') {
    const eligible = (state: ExecutionState) => (kind === 'retry' ? state === 'FAILED' : active(state))
    if (chosen.length) {
      setAction({ action: kind, ids: chosen.filter((id) => eligible(selected[id])) })
      return
    }
    try {
      const q = new URLSearchParams(params)
      q.delete('state')
      q.delete('active')
      if (kind === 'retry') q.set('state', 'FAILED')
      else q.set('active', 'true')
      const ids = (await apiAll<WorkflowRun>('/runs?' + q)).map((r) => r.id)
      if (!ids.length) toast.info('没有可操作的执行记录')
      else setAction({ action: kind, ids })
    } catch (e) {
      toast.error((e as Error).message)
    }
  }
  async function operate(r: WorkflowRun, kind: 'pause' | 'resume') {
    try {
      await post('/runs/' + r.id + '/' + kind)
      refresh()
    } catch (e) {
      toast.error((e as Error).message)
    }
  }
  return (
    <div className="studio-page">
      <div className="page-heading">
        <div className="flex items-center gap-1.5">
          <h1>执行中心</h1>
          <HelpTip label="执行中心说明" text="跟踪任务进度，处理审批和异常中断。" />
        </div>
        <div className="toolbar">
          <Button variant="outline" size="icon" aria-label="刷新执行记录" onClick={refresh}>
            <RefreshCw className={list.loading ? 'animate-spin' : ''} />
          </Button>
          <Button
            disabled={!workflows.data?.length}
            data-tip={workflows.data?.length ? '为多个任务设置输入和并发上限' : '请先创建工作流'}
            onClick={() => setBatch(true)}
          >
            <Layers />
            批量运行
          </Button>
        </div>
      </div>
      {workflows.error && <ErrorState message={workflows.error.message} retry={() => void workflows.refresh()} />}
      {message && (
        <div className="toolbar notice">
          {message}
          <Button size="sm" variant="ghost" onClick={() => setMessage('')}>
            关闭
          </Button>
        </div>
      )}
      <section className="panel runs-list">
        <div className="toolbar filters">
          <Input
            type="search"
            aria-label="搜索执行"
            placeholder="搜索执行 ID 或工作流名称"
            value={params.get('search') ?? ''}
            onChange={(e) => patch('search', e.target.value)}
          />
          <WorkflowSelect
            records={workflows.data ?? []}
            value={params.get('workflowId') ?? ''}
            change={(id) => patch('workflowId', id)}
          />
          <ChoiceSelect
            aria-label="执行状态"
            value={params.has('active') ? 'active' : (params.get('state') ?? '')}
            onValueChange={(nextValue) => {
              if (nextValue === 'active') {
                const next = new URLSearchParams(queryRef.current)
                next.delete('state')
                next.set('active', 'true')
                filter(next)
              } else patch('state', nextValue)
            }}
          >
            <option value="">全部状态</option>
            <option value="active">进行中</option>
            {states.map((s) => (
              <option key={s} value={s}>
                {stateLabels[s]}
              </option>
            ))}
          </ChoiceSelect>
          {query && (
            <Button
              variant="ghost"
              onClick={() => {
                filter(new URLSearchParams())
              }}
            >
              重置筛选
            </Button>
          )}
        </div>
        <div className="toolbar px-4 py-2">
          {params.get('batchId') && <span className="muted">批次 {params.get('batchId')?.slice(0, 8)}</span>}
          {chosen.length > 0 && (
            <Button variant="secondary" size="sm" onClick={() => select({})}>
              清除已选 {chosen.length} 项
            </Button>
          )}
          <span className="flex-1" />
          <Button
            variant="ghost"
            size="sm"
            disabled={chosen.length > 0 && !chosen.some((id) => selected[id] === 'FAILED')}
            onClick={() => void group('retry')}
          >
            <RotateCcw />
            {chosen.length ? '重试所选失败项' : '重试全部失败项'}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={chosen.length > 0 && !chosen.some((id) => active(selected[id]))}
            onClick={() => void group('cancel')}
          >
            <Square />
            {chosen.length ? '停止所选' : '停止全部活动任务'}
          </Button>
        </div>
        {list.error ? (
          <ErrorState message={list.error.message} retry={refresh} />
        ) : list.loading ? (
          <PageLoading />
        ) : !items.length ? (
          <EmptyState title="没有符合条件的执行" description="试试其他筛选条件，或从工作流库开始一次运行。" />
        ) : (
          <>
            <div className="studio-table header">
              <input
                type="checkbox"
                aria-label="选择本页执行"
                checked={all}
                onChange={() => {
                  const next = { ...selected }
                  for (const r of items) {
                    if (all) delete next[r.id]
                    else next[r.id] = r.state
                  }
                  select(next)
                }}
              />
              <span>工作流与执行 ID</span>
              <span>状态</span>
              <span className="hide-small">提交时间</span>
              <span className="hide-mid">耗时</span>
              <span className="text-right">操作</span>
            </div>
            {items.map((r) => (
              <div className="studio-table" key={r.id}>
                <input
                  type="checkbox"
                  aria-label={'选择执行 ' + r.id}
                  checked={!!selected[r.id]}
                  onChange={(e) => {
                    const next = { ...selected }
                    if (e.target.checked) next[r.id] = r.state
                    else delete next[r.id]
                    select(next)
                  }}
                />
                <Link to={'/executions/' + r.id} className="studio-name">
                  <div className="min-w-0">
                    <strong>{r.workflowName ?? r.workflowId}</strong>
                    <small>
                      v{r.workflowVersion} · {r.id.slice(0, 8)}
                      {r.batchId ? ' · 批次 ' + r.batchId.slice(0, 8) : ''}
                    </small>
                  </div>
                </Link>
                <span>
                  <StatusBadge state={r.state} />
                </span>
                <time className="hide-small muted">{formatDate(r.createdAt)}</time>
                <span className="hide-mid muted">{formatDuration(r.durationMs)}</span>
                <div className="row-actions">
                  {r.state === 'RUNNING' && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="暂停执行"
                      onClick={() => void operate(r, 'pause')}
                    >
                      <Pause />
                    </Button>
                  )}
                  {r.state === 'PAUSED' && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="继续执行"
                      onClick={() => void operate(r, 'resume')}
                    >
                      <Play />
                    </Button>
                  )}
                  {active(r.state) && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="取消执行"
                      onClick={() => setAction({ action: 'cancel', ids: [r.id] })}
                    >
                      <Square />
                    </Button>
                  )}
                  {r.state === 'FAILED' && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="重试整次执行"
                      onClick={() => setAction({ action: 'retry', ids: [r.id] })}
                    >
                      <RotateCcw />
                    </Button>
                  )}
                  <Button asChild variant={r.state === 'WAITING' ? 'secondary' : 'ghost'} size="sm">
                    <Link to={'/executions/' + r.id}>
                      {r.state === 'WAITING' ? '处理' : '详情'}
                      <ChevronRight />
                    </Link>
                  </Button>
                </div>
              </div>
            ))}
          </>
        )}
        <Pager page={page} go={go} size={size} total={list.data?.total ?? 0} />
      </section>
      {batch && workflows.data && (
        <BatchDialog
          records={workflows.data}
          ids={initial}
          close={endBatch}
          view={(id) => {
            setBatch(false)
            set({ batchId: id }, { replace: true, state: null })
            go(1)
            select({})
          }}
        />
      )}
      {action && (
        <Confirmation
          title={(action.action === 'retry' ? '重试' : '停止') + ' ' + action.ids.length + ' 项执行？'}
          description={
            action.action === 'retry'
              ? '将按原版本和原输入从头运行，已完成的外部操作可能重复。需要续跑时请前往执行详情。'
              : '确认后会取消这些执行，包括排队和等待中的任务。已完成的外部操作无法撤回。'
          }
          confirm={action.action === 'retry' ? '确认重试' : '确认停止'}
          close={() => setAction(undefined)}
          danger={action.action === 'cancel'}
          disabled={!action.ids.length}
          act={async () => {
            const result = await batchAction(action.action, action.ids)
            select({})
            refresh()
            if (result.errors.length)
              setMessage(
                '已操作 ' +
                  result.succeeded +
                  ' 项，失败 ' +
                  result.errors.length +
                  ' 项。' +
                  result.errors.slice(0, 6).join('，'),
              )
            else toast.success('已处理 ' + result.succeeded + ' 项执行')
          }}
        />
      )}
    </div>
  )
}
