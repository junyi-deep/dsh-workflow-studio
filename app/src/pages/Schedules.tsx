import { useEffect, useState } from 'react'
import { CalendarClock, Download, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { ActionButton } from '@/components/action-button'
import { Confirmation, Pager, WorkflowSelect } from '@/components/collection'
import { EmptyState, ErrorState, PageLoading } from '@/components/page-state'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { useApiData } from '@/hooks/use-api'
import { api, downloadText, post } from '@/lib/api'
import { inputText, redactDefinition, runRisks } from '@/lib/workflow'
import type { WorkflowRecord } from '@/lib/types'
import './schedules.css'

type Schedule = {
  id: string
  workflowId: string
  workflowVersion?: number
  triggerNodeId?: string
  cron: string
  timezone: string
  enabled: boolean
  input?: unknown
  nextRunAt?: string | null
  lastRunAt?: string | null
  lastError?: string | null
  missedAt?: string | null
  createdAt: string
  updatedAt: string
}

type Operation = { kind: 'create' } | { kind: 'edit' | 'enable' | 'disable' | 'delete'; schedule: Schedule }
const pageSize = 12
const presets = [
  ['工作日 09:00', '0 9 * * 1-5'],
  ['每天 09:00', '0 9 * * *'],
  ['每小时', '0 * * * *'],
  ['每 15 分钟', '*/15 * * * *'],
]
const zones = [
  ...new Set([
    'Asia/Shanghai',
    'UTC',
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(Intl.supportedValuesOf?.('timeZone') ?? []),
  ]),
]
const time = (date: string | null | undefined, timezone: string) => {
  if (!date) return '—'
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(date))
  } catch {
    return date
  }
}
const entryNodes = (workflow?: WorkflowRecord) =>
  workflow?.definition.nodes.filter((n) =>
    /(^trigger[._-]|[._-]trigger$|^(manual|schedule|interval|event|file|webhook)$)/i.test(n.type),
  ) ?? []
function defaultEntry(workflow?: WorkflowRecord, current?: string) {
  const entries = entryNodes(workflow)
  if (entries.some((item) => item.id === current)) return current!
  const manual = entries.filter((node) => /manual/i.test(node.type))
  return entries.length === 1 ? entries[0].id : manual.length === 1 ? manual[0].id : ''
}

function Editor({
  current,
  records,
  enable,
  close,
  saved,
}: {
  current?: Schedule
  records: WorkflowRecord[]
  enable: boolean
  close: () => void
  saved: (item: Schedule) => void
}) {
  const initial = records.find((item) => item.id === current?.workflowId)
  const [workflowId, setWorkflowId] = useState(current?.workflowId ?? '')
  const [triggerId, setTriggerId] = useState(defaultEntry(initial, current?.triggerNodeId))
  const [cron, setCron] = useState(current?.cron ?? presets[0][1])
  const [timezone, setTimezone] = useState(current?.timezone ?? 'Asia/Shanghai')
  const [input, setInput] = useState(JSON.stringify(current?.input === undefined ? {} : current.input, null, 2))
  const [enabled, setEnabled] = useState(enable || !current || current.enabled)
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const workflow = records.find((item) => item.id === workflowId)
  const entries = entryNodes(workflow)
  const risks = workflow?.risks ?? (workflow ? runRisks(workflow.definition) : [])
  const mustConfirm = enabled && risks.length > 0
  const changed =
    current && workflow && current.workflowId === workflow.id && current.workflowVersion !== workflow.version
  function choose(id: string) {
    const next = records.find((w) => w.id === id)
    setWorkflowId(id)
    setTriggerId(defaultEntry(next))
    setInput(inputText(next?.definition))
    setTimezone(next?.definition.settings.timezone ?? 'Asia/Shanghai')
    setConfirmed(false)
    setError('')
  }
  async function save() {
    if (!workflow || (mustConfirm && !confirmed)) return
    setError('')
    if (cron.trim().split(/\s+/).length !== 5) {
      setError('请按分、时、日、月、周填写五段 Cron 表达式。')
      return
    }
    try {
      new Intl.DateTimeFormat('zh-CN', { timeZone: timezone.trim() })
    } catch {
      setError('请选择有效的 IANA 时区。')
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(input)
    } catch {
      setError('运行输入不是有效的 JSON，请检查引号和逗号。')
      return
    }
    setBusy(true)
    try {
      const updated = await post<Schedule>(
        current ? '/schedules/' + current.id : '/schedules',
        {
          workflowId: workflow.id,
          expectedVersion: workflow.version,
          triggerNodeId: triggerId || undefined,
          cron: cron.trim(),
          timezone: timezone.trim(),
          enabled,
          input: parsed,
          confirmRisk: mustConfirm && confirmed,
        },
        current ? 'PATCH' : 'POST',
      )
      saved(updated)
    } catch (cause) {
      setError((cause as Error).message)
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
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{enable ? '启用计划' : current ? '编辑计划' : '新建计划'}</DialogTitle>
          <DialogDescription>
            计划绑定所选工作流版本。保存新版本后，需要重新确认计划才能继续自动运行。
          </DialogDescription>
        </DialogHeader>
        <div className="form-grid">
          <label className="field">
            工作流
            <WorkflowSelect
              label="计划工作流"
              placeholder="选择工作流"
              records={records}
              value={workflowId}
              change={choose}
            />
          </label>
          <label className="field">
            触发入口
            <select
              aria-label="触发入口"
              data-tip="只执行所选入口的分支"
              disabled={!entries.length}
              value={triggerId}
              onChange={(e) => {
                setTriggerId(e.target.value)
                setConfirmed(false)
              }}
            >
              {!triggerId && (
                <option value="">
                  {!workflow ? '先选择工作流' : entries.length ? '请选择入口' : '使用工作流起点'}
                </option>
              )}
              {entries.map((node) => (
                <option key={node.id} value={node.id}>
                  {node.name} · {node.id}
                </option>
              ))}
            </select>
          </label>
        </div>
        {changed && (
          <p className="notice">
            计划{current.workflowVersion ? '原绑定 v' + current.workflowVersion : '尚未绑定版本'}。保存后绑定 v
            {workflow.version}，请核对触发入口和输入。
          </p>
        )}
        <div className="form-grid">
          <label className="field">
            Cron（分 时 日 月 周）
            <Input
              className="font-mono"
              aria-label="Cron（分 时 日 月 周）"
              value={cron}
              onChange={(e) => setCron(e.target.value)}
              spellCheck={false}
            />
          </label>
          <label className="field">
            IANA 时区
            <Input
              aria-label="IANA 时区"
              data-tip="选择时区，或输入完整的 IANA 时区名称"
              list="schedule-zones"
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
            />
            <datalist id="schedule-zones">
              {zones.map((zone) => (
                <option key={zone} value={zone} />
              ))}
            </datalist>
          </label>
        </div>
        <div className="toolbar" aria-label="常用时间">
          {presets.map(([label, value]) => (
            <Button
              key={value}
              size="sm"
              variant={cron === value ? 'secondary' : 'outline'}
              onClick={() => setCron(value)}
            >
              {label}
            </Button>
          ))}
        </div>
        <label className="field">
          运行输入 JSON
          <Textarea
            aria-label="运行输入 JSON"
            value={input}
            className="max-h-52 min-h-24 font-mono text-xs"
            onChange={(e) => setInput(e.target.value)}
            spellCheck={false}
          />
          <span className="muted">输入会随计划保存。请在节点中引用凭据，避免在这里填写密钥。</span>
        </label>
        <div className="toolbar">
          <Switch
            id="schedule-enabled"
            data-tip="启用后按所选时区自动运行"
            checked={enabled}
            onCheckedChange={(on) => {
              setEnabled(on)
              setConfirmed(false)
            }}
          />
          <label className="text-sm" htmlFor="schedule-enabled">
            保存后启用
          </label>
        </div>
        {mustConfirm && (
          <div className="notice">
            <p>以下节点将按计划自动运行，请核对其操作权限。</p>
            <ul className="my-1 max-h-24 list-disc overflow-y-auto pl-5">
              {risks.map((risk, index) => (
                <li key={index}>{risk}</li>
              ))}
            </ul>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
              我确认允许 v{workflow?.version} 自动执行这些操作
            </label>
          </div>
        )}
        {error && (
          <p role="alert" className="notice problem">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button disabled={busy} variant="outline" onClick={close}>
            取消
          </Button>
          <Button
            disabled={busy || !workflow || (entries.length > 0 && !triggerId) || (mustConfirm && !confirmed)}
            onClick={() => void save()}
          >
            {busy ? '正在保存…' : '保存计划'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default function Schedules() {
  const schedules = useApiData<Schedule[]>(() => api('/schedules'))
  const workflows = useApiData<WorkflowRecord[]>(() => api('/workflows'))
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState('')
  const [page, setPage] = useState(1)
  const [operation, setOperation] = useState<Operation | null>(null)
  const [editing, setEditing] = useState<WorkflowRecord[]>([])
  const all = schedules.data ?? []
  const byId = new Map(workflows.data?.map((w) => [w.id, w]))
  const name = (item: Schedule) =>
    byId.get(item.workflowId)?.definition.name ?? '工作流 ' + item.workflowId.slice(0, 8)
  const problem = (item: Schedule) =>
    !!item.lastError || !!item.missedAt || item.workflowVersion !== byId.get(item.workflowId)?.version
  const matches = all
    .filter(
      (item) =>
        (!scope || (scope === 'issues' ? problem(item) : item.enabled === (scope === 'enabled'))) &&
        [name(item), item.cron, item.timezone, item.triggerNodeId ?? ''].some((value) =>
          value.toLowerCase().includes(query.trim().toLowerCase()),
        ),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const currentPage = Math.min(page, Math.max(1, Math.ceil(matches.length / pageSize)))
  const visible = matches.slice((currentPage - 1) * pageSize, currentPage * pageSize)
  const selected = operation && operation.kind !== 'create' ? operation.schedule : undefined
  const reload = () => Promise.all([schedules.refresh(true), workflows.refresh(true)])
  const refreshSchedules = schedules.refresh
  const refreshWorkflows = workflows.refresh
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden && !operation) {
        void refreshSchedules(true)
        void refreshWorkflows(true)
      }
    }, 30000)
    return () => window.clearInterval(timer)
  }, [refreshSchedules, refreshWorkflows, operation])
  async function edit(op: Operation) {
    if (op.kind === 'disable' || op.kind === 'delete') {
      setOperation(op)
      return
    }
    const latest = await workflows.refresh(true)
    if (!latest) return
    setEditing(latest)
    setOperation(op)
  }
  function exportSchedules() {
    const masked = redactDefinition(matches)
    downloadText('dsh-schedules.json', JSON.stringify(masked, null, 2))
  }
  return (
    <div className="studio-page schedules-page">
      <div className="page-heading">
        <div>
          <h1>计划</h1>
          <p>按 Cron 和时区自动运行工作流。下次和上次触发时间均按计划时区显示。</p>
        </div>
        <div className="toolbar">
          <ActionButton
            label="刷新计划"
            tooltip="重新获取调度状态和工作流版本"
            variant="outline"
            size="icon"
            loading={schedules.loading}
            onClick={() => void reload()}
          >
            <RefreshCw aria-hidden />
          </ActionButton>
          <ActionButton
            label="导出计划"
            tooltip="导出当前筛选范围的脱敏 JSON"
            variant="outline"
            disabled={!matches.length}
            onClick={exportSchedules}
          >
            <Download aria-hidden />
            导出
          </ActionButton>
          <Button data-tip="为工作流创建 Cron 计划" onClick={() => void edit({ kind: 'create' })}>
            <Plus aria-hidden />
            新建计划
          </Button>
        </div>
      </div>
      {(schedules.error || workflows.error) && (
        <ErrorState message={(schedules.error || workflows.error)!.message} retry={() => void reload()} />
      )}
      <section className="panel schedule-table" aria-label="计划列表">
        <div className="filters toolbar">
          <Input
            type="search"
            placeholder="搜索工作流、Cron、时区或入口"
            aria-label="搜索计划"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setPage(1)
            }}
          />
          <select
            data-tip="按启用状态或异常筛选"
            aria-label="计划状态"
            value={scope}
            onChange={(e) => {
              setScope(e.target.value)
              setPage(1)
            }}
          >
            <option value="">全部状态</option>
            <option value="enabled">已启用</option>
            <option value="disabled">已停用</option>
            <option value="issues">异常或漏跑</option>
          </select>
        </div>
        {schedules.loading ? (
          <PageLoading />
        ) : !matches.length ? (
          <EmptyState
            title={all.length ? '没有匹配的计划' : '还没有计划'}
            description={all.length ? '请调整搜索内容或筛选条件。' : '用右上角的「新建计划」安排首次自动运行。'}
          />
        ) : (
          <>
            <div className="studio-table header">
              <span>工作流与版本</span>
              <span>执行时间</span>
              <span>下次与上次触发</span>
              <span>状态</span>
              <span className="text-right">操作</span>
            </div>
            {visible.map((item) => {
              const workflow = byId.get(item.workflowId)
              const trigger = workflow?.definition.nodes.find((n) => n.id === item.triggerNodeId)
              const stale = workflow && workflow.version !== item.workflowVersion
              const workflowName = name(item)
              return (
                <article key={item.id} className="studio-table">
                  <Link to={'/designer/' + item.workflowId} className="studio-name">
                    <span className="control-icon">
                      <CalendarClock className="size-[17px]" aria-hidden />
                    </span>
                    <span className="min-w-0">
                      <strong>{workflowName}</strong>
                      <small>
                        {item.workflowVersion ? 'v' + item.workflowVersion : '未绑定版本'} ·{' '}
                        {trigger?.name ?? item.triggerNodeId ?? '工作流起点'}
                      </small>
                    </span>
                  </Link>
                  <div className="schedule-cron">
                    <code>{item.cron}</code>
                    <small>{item.timezone}</small>
                  </div>
                  <div className="schedule-date">
                    <span>下次 {item.enabled ? time(item.nextRunAt, item.timezone) : '—'}</span>
                    <small>上次 {time(item.lastRunAt, item.timezone)}</small>
                  </div>
                  <div className="toolbar schedule-toggle">
                    <Switch
                      checked={item.enabled}
                      aria-label={(item.enabled ? '停用' : '启用') + workflowName + ' 的计划'}
                      data-tip={item.enabled ? '停止今后的定时触发' : '检查当前版本并启用自动调度'}
                      onCheckedChange={(on) => void edit({ kind: on ? 'enable' : 'disable', schedule: item })}
                    />
                    <span>{item.enabled ? '已启用' : '已停用'}</span>
                  </div>
                  <div className="row-actions">
                    <ActionButton
                      label={'编辑 ' + workflowName + ' 的计划'}
                      tooltip="修改入口、Cron、时区与运行输入"
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => void edit({ kind: 'edit', schedule: item })}
                    >
                      <Pencil aria-hidden />
                    </ActionButton>
                    <ActionButton
                      label={'删除 ' + workflowName + ' 的计划'}
                      tooltip="删除这条计划，保留工作流和运行记录"
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => void edit({ kind: 'delete', schedule: item })}
                    >
                      <Trash2 aria-hidden />
                    </ActionButton>
                  </div>
                  {problem(item) && (
                    <div className="notice col-span-full">
                      {stale && <p>工作流已更新至 v{workflow.version}，请编辑计划并重新确认。</p>}
                      {item.missedAt && <p>上次漏跑 {time(item.missedAt, item.timezone)}</p>}
                      {item.lastError && <p>{item.lastError}</p>}
                    </div>
                  )}
                </article>
              )
            })}
            <Pager page={currentPage} total={matches.length} size={pageSize} go={setPage} />
          </>
        )}
      </section>
      <p className="muted">
        若上次运行尚未结束，或服务恢复时已错过触发时间一分钟以上，系统会记录漏跑并跳过该次执行。
      </p>
      {operation && (operation.kind === 'create' || operation.kind === 'edit' || operation.kind === 'enable') && (
        <Editor
          records={editing}
          current={selected}
          enable={operation.kind === 'enable'}
          close={() => setOperation(null)}
          saved={(item) => {
            setOperation(null)
            setPage(1)
            setScope('')
            setQuery('')
            toast.success(
              item.enabled
                ? '计划已启用，下次执行 ' + time(item.nextRunAt, item.timezone)
                : '计划已保存，当前停用',
            )
            void reload()
          }}
        />
      )}
      {selected && operation?.kind === 'delete' && (
        <Confirmation
          title="删除计划？"
          description={'删除「' + name(selected) + '」的 ' + selected.cron + ' 计划。工作流和历史执行将保留。'}
          confirm="删除计划"
          danger
          close={() => setOperation(null)}
          act={async () => {
            await api('/schedules/' + selected.id, { method: 'DELETE' })
            toast.success('计划已删除')
            await reload()
          }}
        />
      )}
      {selected && operation?.kind === 'disable' && (
        <Confirmation
          title="停用计划？"
          description={'暂停「' + name(selected) + '」今后的自动运行，已经启动的执行将继续。'}
          confirm="停用计划"
          close={() => setOperation(null)}
          act={async () => {
            await post('/schedules/' + selected.id, { enabled: false }, 'PATCH')
            toast.success('计划已停用')
            await reload()
          }}
        />
      )}
    </div>
  )
}
