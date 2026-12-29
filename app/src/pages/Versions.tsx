import { HelpTip } from '@/components/context-help'
import { ChoiceSelect } from '@/components/choice-select'
import { useState, type CSSProperties } from 'react'
import { Link, useSearchParams } from 'react-router'
import { ArrowLeftRight, Download, GitCompare, History, PencilRuler, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { ActionButton } from '@/components/action-button'
import { WorkflowDiff } from '@/components/diff'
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
import { useApiData } from '@/hooks/use-api'
import { api, apiAll, ApiError, post } from '@/lib/api'
import { formatFullDate } from '@/lib/format'
import type { WorkflowRecord } from '@/lib/types'
import { exportDefinition, runRisks } from '@/lib/workflow'

export default function Versions() {
  const [params, setParams] = useSearchParams()
  const workflows = useApiData(() => apiAll<WorkflowRecord>('/workflows'))
  const selected = params.get('workflowId') || workflows.data?.[0]?.id
  const exists = workflows.data?.some((item) => item.id === selected)
  return (
    <div className="studio-page">
      <header className="page-heading">
        <div className="flex items-center gap-1.5">
          <h1>版本历史</h1>
          <HelpTip label="版本历史说明" text="对比节点、参数和连线。恢复后会生成新版本，保留已有记录。" />
        </div>
        {exists && (
          <Button asChild variant="outline" data-tip="在设计器中打开当前版本">
            <Link to={'/designer/' + selected}>
              <PencilRuler aria-hidden />
              打开设计器
            </Link>
          </Button>
        )}
      </header>
      {workflows.loading ? (
        <PageLoading />
      ) : workflows.error ? (
        <ErrorState message={workflows.error.message} retry={() => void workflows.refresh()} />
      ) : !workflows.data?.length ? (
        <EmptyState
          title="还没有工作流"
          description="在设计器中保存工作流后，便可在这里查看历史版本。"
          action={
            <Button asChild>
              <Link to="/designer/new">新建工作流</Link>
            </Button>
          }
        />
      ) : (
        <>
          <label className="field max-w-lg">
            <span>工作流</span>
            <ChoiceSelect
              aria-label="工作流"
              value={exists ? selected : ''}
              onValueChange={(nextValue) => setParams({ workflowId: nextValue })}
            >
              {!exists && (
                <option value="" disabled>
                  该工作流已不存在，请重新选择
                </option>
              )}
              {workflows.data.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.definition.name} · {row.id.slice(0, 8)}
                </option>
              ))}
            </ChoiceSelect>
          </label>
          {exists && selected && (
            <VersionsFor key={selected} id={selected} onRestore={() => void workflows.refresh(true)} />
          )}
        </>
      )}
    </div>
  )
}

function VersionsFor({ id, onRestore }: { id: string; onRestore: () => void }) {
  const path = '/workflows/' + encodeURIComponent(id) + '/versions'
  const snapshots = useApiData(async () =>
    (await api<WorkflowRecord[]>(path)).sort((a, b) => b.version - a.version),
  )
  const [from, setFrom] = useState<number>()
  const [to, setTo] = useState<number>()
  const [target, setTarget] = useState<WorkflowRecord>()
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  if (snapshots.loading) return <PageLoading />
  if (snapshots.error)
    return <ErrorState message={snapshots.error.message} retry={() => void snapshots.refresh()} />
  const versions = snapshots.data ?? []
  const current = versions[0]
  if (!current) return <EmptyState title="还没有可查看的版本" description="保存后将生成首个版本。" />
  const before = versions.find((item) => item.version === from) ?? versions[1] ?? current
  const after = versions.find((item) => item.version === to) ?? current
  const risks = target ? runRisks(target.definition) : []

  function picker(label: string, selected: WorkflowRecord, change: (version: number) => void) {
    return (
      <label className="field flex-1 basis-48">
        <span>{label}</span>
        <ChoiceSelect
          aria-label={label}
          value={selected.version}
          onValueChange={(nextValue) => change(Number(nextValue))}
        >
          {versions.map((item) => (
            <option key={item.version} value={item.version}>
              v{item.version}
              {item === current ? '（当前）' : ''} · {formatFullDate(item.createdAt)}
            </option>
          ))}
        </ChoiceSelect>
      </label>
    )
  }

  async function restore() {
    if (!target || busy) return
    setBusy(true)
    try {
      const restored = await post<WorkflowRecord>(path + '/' + target.version + '/restore', {
        expectedVersion: current.version,
      })
      setTarget(undefined)
      setFrom(current.version)
      setTo(restored.version)
      setFeedback('')
      toast.success('已恢复为 v' + restored.version + '，自动触发已停用')
      await snapshots.refresh()
      onRestore()
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        setTarget(undefined)
        setFrom(target.version)
        setTo(undefined)
        setFeedback('恢复已取消。工作流已被修改，以下是最新版本，请重新对比后确认。')
        await snapshots.refresh()
        onRestore()
      } else toast.error(cause instanceof Error ? cause.message : '恢复失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {feedback && (
        <p role="alert" className="notice">
          {feedback}
        </p>
      )}
      {versions.length > 1 && (
        <section className="panel studio-block p-5">
          <div className="toolbar">
            <GitCompare className="size-4 text-primary" aria-hidden />
            <h2>版本对比</h2>
          </div>
          <div className="toolbar items-end">
            {picker('基准版本', before, setFrom)}
            <ActionButton
              label="交换版本"
              tooltip="交换基准版本和对比版本"
              variant="outline"
              size="icon"
              onClick={() => {
                setFrom(after.version)
                setTo(before.version)
              }}
            >
              <ArrowLeftRight aria-hidden />
            </ActionButton>
            {picker('对比版本', after, setTo)}
          </div>
          <WorkflowDiff
            key={before.version + '-' + after.version}
            before={before.definition}
            after={after.definition}
          />
        </section>
      )}
      <section
        className="panel overflow-hidden"
        style={
          { '--columns': '1.2fr 1fr 1fr 186px', '--middle': '1fr 1fr 186px', '--small': '1fr' } as CSSProperties
        }
      >
        <header className="section-title">
          <h2>保存记录</h2>
          <span className="muted">共 {versions.length} 个版本</span>
        </header>
        <div className="studio-table header" aria-hidden>
          <span>版本</span>
          <span>保存时间</span>
          <span className="hide-mid">规模</span>
          <span className="text-right">操作</span>
        </div>
        {versions.map((item) => (
          <article className="studio-table text-sm" key={item.version}>
            <div className="studio-name">
              <span className="control-icon">
                <History className="size-4" aria-hidden />
              </span>
              <div className="min-w-0">
                <strong>
                  v{item.version}
                  {item === current && <span className="ml-2 text-xs text-primary">当前版本</span>}
                </strong>
                <small>{item.definition.name}</small>
              </div>
            </div>
            <time className="muted" dateTime={item.createdAt}>
              {formatFullDate(item.createdAt)}
            </time>
            <div className="hide-mid muted">
              {item.definition.nodes.length} 个节点 · {item.definition.edges.length} 条连线
            </div>
            <div className="row-actions">
              {item !== current && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    data-tip={'对比 v' + item.version + ' 和当前版本'}
                    onClick={() => {
                      setFrom(item.version)
                      setTo(current.version)
                      document
                        .querySelector('.studio-diff')
                        ?.closest('section')
                        ?.scrollIntoView({ block: 'start' })
                    }}
                  >
                    <GitCompare aria-hidden />
                    对比
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={'恢复 v' + item.version}
                    data-tip={'将 v' + item.version + ' 的内容恢复为新版本'}
                    onClick={() => setTarget(item)}
                  >
                    <RotateCcw aria-hidden />
                    恢复
                  </Button>
                </>
              )}
              <ActionButton
                label={'导出 v' + item.version}
                tooltip={'导出 v' + item.version + ' 的脱敏 JSON'}
                size="icon-sm"
                variant="ghost"
                onClick={() => exportDefinition(item.definition, item.version)}
              >
                <Download aria-hidden />
              </ActionButton>
            </div>
          </article>
        ))}
      </section>
      <Dialog
        open={!!target}
        onOpenChange={(open) => {
          if (!open && !busy) setTarget(undefined)
        }}
      >
        {target && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>恢复 v{target.version} 为新版本</DialogTitle>
              <DialogDescription>
                将用「{target.definition.name}」的历史内容创建 v{current.version + 1}。当前 v{current.version}{' '}
                和已有运行记录仍会保留。
              </DialogDescription>
            </DialogHeader>
            <p className="notice">
              恢复后自动触发将停用。请核对凭据、外部地址及子工作流，再到工作流页重新启用。
              {risks.length > 0 && <>请特别检查这些节点：{risks.join('、')}。</>}
            </p>
            <WorkflowDiff before={current.definition} after={target.definition} />
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setTarget(undefined)}>
                取消
              </Button>
              <Button disabled={busy} onClick={() => void restore()}>
                {busy ? '恢复中…' : '确认恢复'}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  )
}
