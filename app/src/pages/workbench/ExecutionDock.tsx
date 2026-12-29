import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Crosshair, ExternalLink, ListRestart, Square, X } from 'lucide-react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { ActionButton } from '@/components/action-button'
import { Button } from '@/components/ui/button'
import { StatusBadge } from '@/components/status-badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api } from '@/lib/api'
import { formatDuration, stateLabels } from '@/lib/format'
import type { NodeRun } from '@/lib/types'
import { DataPair, Decision, LogPanel, NodeDetails } from './ExecutionDetails'
import { Choice } from './NodeSettings'
import { problem } from './editor'
import { terminal, type useExecution } from './execution'
import { preferRecord } from './graph'
import './execution-dock.css'

const storedHeight = 'workflow-studio:execution-height'
function useDockHeight() {
  const panel = useRef<HTMLElement>(null)
  const drag = useRef<{ pointerId: number; y: number; height: number } | null>(null)
  const [space, setSpace] = useState(640)
  const [preferred, resize] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(storedHeight))
      return Number.isFinite(saved) && saved > 0 ? saved : 0
    } catch {
      return 0
    }
  })
  useLayoutEffect(() => {
    const dock = panel.current
    const body = dock?.parentElement?.querySelector('.graph-body')
    if (!dock || !body) return
    // The canvas absorbs the remaining space, even when the toolbar wraps or an editor notice opens.
    const measure = () =>
      setSpace(Math.round(body.getBoundingClientRect().height + dock.getBoundingClientRect().height))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    observer.observe(dock)
    return () => observer.disconnect()
  }, [])
  const max = Math.max(110, space - Math.min(150, Math.round(space * 0.3)))
  const min = Math.min(max, 200)
  const clamp = (value: number) => Math.min(max, Math.max(min, value))
  const height = clamp(preferred || Math.min(360, Math.round(space * 0.4)))
  function save(value: number) {
    resize(value)
    try {
      localStorage.setItem(storedHeight, String(value))
    } catch {
      /* private browsing */
    }
  }
  const handle = (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-label="调整运行面板高度"
      aria-valuemin={min}
      aria-valuenow={height}
      aria-valuemax={max}
      aria-valuetext={height + ' 像素'}
      className="execution-resize"
      data-tip="上下拖动或按 ↑ ↓ 调整高度，双击恢复默认"
      onDoubleClick={() => save(0)}
      onKeyDown={(event) => {
        const next = { ArrowUp: height + 20, ArrowDown: height - 20, Home: min, End: max }[event.key]
        if (typeof next !== 'number') return
        event.preventDefault()
        event.stopPropagation()
        save(clamp(next))
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { pointerId: event.pointerId, y: event.clientY, height }
      }}
      onPointerMove={(event) => {
        const origin = drag.current
        if (origin?.pointerId === event.pointerId) resize(clamp(origin.height + origin.y - event.clientY))
      }}
      onPointerUp={(event) => {
        const origin = drag.current
        if (origin?.pointerId === event.pointerId && event.clientY !== origin.y)
          save(clamp(origin.height + origin.y - event.clientY))
      }}
      onLostPointerCapture={() => {
        drag.current = null
      }}
    />
  )
  return { panel, height, handle }
}

type Props = {
  id: string
  execution: ReturnType<typeof useExecution>
  selectedNodeId?: string
  onSelectNode: (nodeId?: string, recordId?: string) => void
  onClose?: () => void
  categories?: Map<string, string>
  onRetry?: (nodeId: string) => void
  diagnosis?: { explanation: string; suggestions: string[] }
  onDismissDiagnosis?: () => void
}

export function ExecutionDock({
  id,
  execution,
  selectedNodeId,
  onSelectNode,
  onClose,
  categories,
  onRetry,
  diagnosis,
  onDismissDiagnosis,
}: Props) {
  const navigate = useNavigate()
  const { run, version, logs, error, refresh } = execution
  const { panel, height, handle } = useDockHeight()
  const contentId = useId()
  const [collapsed, setCollapsed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState('io')
  const [pickedId, pick] = useState<string>()
  const [lastNode, setLastNode] = useState(selectedNodeId)
  const [lastDiagnosis, setLastDiagnosis] = useState(diagnosis)
  if (lastNode !== selectedNodeId) {
    setLastNode(selectedNodeId)
    if (!run?.nodes.some((n) => n.nodeId === selectedNodeId && n.id === pickedId)) pick(undefined)
  }
  if (lastDiagnosis !== diagnosis) {
    setLastDiagnosis(diagnosis)
    if (diagnosis) {
      setCollapsed(false)
      setTab('diagnose')
    } else if (tab === 'diagnose') setTab('io')
  }
  const definitions = new Map(version?.definition.nodes.map((n) => [n.id, n]))
  const nodeName = (nodeId: string) => definitions.get(nodeId)?.name || nodeId
  const records = selectedNodeId ? (run?.nodes.filter((n) => n.nodeId === selectedNodeId) ?? []) : []
  const selected = records.find((n) => n.id === pickedId) ?? preferRecord(records)
  const visibleLogs = selected ? logs.filter((log) => log.nodeRunId === selected.id) : selectedNodeId ? [] : logs
  const waiting = run?.state === 'WAITING' ? run.nodes.find((n) => n.state === 'WAITING') : undefined
  const failure = run?.nodes.find((n) => n.state === 'FAILED')
  const options: [string, string][] = [['all', '全部节点']]
  if (selectedNodeId && !selected) options.push(['empty', nodeName(selectedNodeId) + ' · 暂无记录'])
  for (const record of run?.nodes ?? []) {
    options.push([
      record.id,
      nodeName(record.nodeId) + ' · 迭代 ' + record.iteration + ' · ' + stateLabels[record.state],
    ])
  }
  function select(record?: NodeRun) {
    pick(record?.id)
    onSelectNode(record?.nodeId, record?.id)
  }
  async function cancel() {
    setBusy(true)
    try {
      await api('/runs/' + id + '/cancel', { method: 'POST' })
      refresh()
    } catch (cause) {
      toast.error(problem(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <aside
      ref={panel}
      className="execution-dock execution-details"
      aria-label="运行情况"
      style={{ height: collapsed ? 'auto' : height }}
    >
      {!collapsed && handle}
      <Tabs value={tab} onValueChange={setTab} className="min-h-0 gap-0">
        <header className="execution-dock-header">
          <div className="execution-dock-title">
            <h3 className="shrink-0 font-semibold">运行情况</h3>
            {onClose && run && <StatusBadge state={selectedNodeId ? (selected?.state ?? null) : run.state} />}
            {collapsed && selectedNodeId && (
              <span className="truncate text-muted-foreground">{nodeName(selectedNodeId)}</span>
            )}
          </div>
          {!collapsed && run && (
            <div className="execution-dock-filters">
              <TabsList aria-label="运行数据">
                <TabsTrigger value="io">{selectedNodeId ? '节点 I/O' : '执行 I/O'}</TabsTrigger>
                <TabsTrigger value="logs">
                  日志
                  <span className="tabular-nums text-muted-foreground" aria-hidden>
                    {visibleLogs.length}
                  </span>
                </TabsTrigger>
                {diagnosis && <TabsTrigger value="diagnose">诊断</TabsTrigger>}
              </TabsList>
              <div className="execution-dock-select">
                <Choice
                  title="选择节点运行"
                  options={options}
                  value={selected?.id ?? (selectedNodeId ? 'empty' : 'all')}
                  set={(value) => select(run.nodes.find((n) => n.id === value))}
                />
              </div>
              {selectedNodeId && (
                <ActionButton
                  size="icon-sm"
                  variant="ghost"
                  label="查看全部节点"
                  tooltip="取消选中，恢复整个工作流的输入、输出和日志"
                  onClick={() => select()}
                >
                  <ListRestart aria-hidden />
                </ActionButton>
              )}
            </div>
          )}
          <div className="execution-dock-actions">
            {onClose && (
              <>
                {run && !terminal(run) && (
                  <ActionButton
                    size="icon-sm"
                    variant="ghost"
                    label="取消执行"
                    tooltip="停止本次执行及待运行节点"
                    loading={busy}
                    onClick={() => void cancel()}
                  >
                    <Square aria-hidden />
                  </ActionButton>
                )}
                <ActionButton
                  size="icon-sm"
                  variant="ghost"
                  label="打开执行详情"
                  tooltip="查看完整执行、诊断、重试和导出"
                  onClick={() => navigate('/executions/' + id)}
                >
                  <ExternalLink aria-hidden />
                </ActionButton>
              </>
            )}
            <ActionButton
              size="icon-sm"
              variant="ghost"
              label={collapsed ? '展开运行面板' : '收起运行面板'}
              tooltip={collapsed ? '展开输入、输出和日志' : '收起面板，为画布留出更多空间'}
              aria-expanded={!collapsed}
              aria-controls={contentId}
              onClick={() => setCollapsed(!collapsed)}
            >
              {collapsed ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
            </ActionButton>
            {onClose && (
              <ActionButton
                size="icon-sm"
                variant="ghost"
                label="关闭运行面板"
                tooltip="关闭此次运行记录，后台执行不受影响"
                onClick={onClose}
              >
                <X aria-hidden />
              </ActionButton>
            )}
          </div>
        </header>
        <div id={contentId} hidden={collapsed} className="execution-dock-content">
          {error ? (
            <div className="flex items-center gap-2 px-3 py-1 text-xs" role="alert">
              <span className="graph-error">{error}</span>
              <Button size="sm" variant="outline" onClick={refresh}>
                重新加载
              </Button>
            </div>
          ) : !run || !version ? (
            <p className="p-3 text-xs text-muted-foreground" role="status">
              正在读取运行记录…
            </p>
          ) : (
            <>
              <TabsContent
                value="io"
                key={selected?.id ?? selectedNodeId ?? 'all'}
                className="execution-tab pretty-scroll"
              >
                {selectedNodeId ? (
                  selected ? (
                    <NodeDetails
                      node={selected}
                      definition={definitions.get(selected.nodeId)}
                      category={categories?.get(selected.nodeType)}
                      retry={
                        onRetry && run.state === 'FAILED' && selected.state === 'FAILED'
                          ? () => onRetry(selected.nodeId)
                          : undefined
                      }
                      waiting={run.state === 'WAITING'}
                      done={refresh}
                    />
                  ) : (
                    <p className="text-xs text-muted-foreground">{nodeName(selectedNodeId)} 暂无运行记录</p>
                  )
                ) : (
                  <div className="execution-columns">
                    <div className="execution-meta pretty-scroll space-y-2">
                      {run.parentRunId && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => navigate('/executions/' + run.parentRunId)}
                        >
                          打开父流程执行
                        </Button>
                      )}
                      {(run.error || (failure && run.state === 'FAILED')) && (
                        <div className="space-y-2">
                          <p role="alert" className="graph-error">
                            {run.error || failure?.error}
                          </p>
                          {failure && (
                            <ActionButton
                              variant="outline"
                              size="sm"
                              label="定位失败节点"
                              tooltip="居中查看失败节点、错误和尝试记录"
                              onClick={() => select(failure)}
                            >
                              <Crosshair aria-hidden />
                              定位失败节点
                            </ActionButton>
                          )}
                        </div>
                      )}
                      {waiting && (
                        <>
                          <ActionButton
                            variant="ghost"
                            size="sm"
                            label="前往处理"
                            tooltip="居中查看等待处理的节点和运行数据"
                            onClick={() => select(waiting)}
                          >
                            <Crosshair aria-hidden />
                            <span className="truncate">{nodeName(waiting.nodeId)}</span> · 前往处理
                          </ActionButton>
                          <Decision
                            key={waiting.id}
                            node={waiting}
                            definition={definitions.get(waiting.nodeId)}
                            done={refresh}
                          />
                        </>
                      )}
                      <div className="flex min-h-8 items-center justify-between">
                        <h4 className="font-semibold">节点记录 · {run.nodes.length}</h4>
                        <span className="text-muted-foreground">{formatDuration(run.durationMs)}</span>
                      </div>
                      {!run.nodes.length && <p className="text-muted-foreground">等待第一个节点开始执行…</p>}
                      <div>
                        {run.nodes.map((record) => (
                          <ActionButton
                            key={record.id}
                            size="sm"
                            variant="ghost"
                            className="w-full justify-start px-1"
                            label={'查看 ' + nodeName(record.nodeId) + ' 迭代 ' + record.iteration}
                            tooltip={'定位 ' + nodeName(record.nodeId) + ' 并查看该次运行数据'}
                            onClick={() => select(record)}
                          >
                            <StatusBadge state={record.state} />
                            <span className="truncate">{nodeName(record.nodeId)}</span>
                            {record.iteration > 0 && (
                              <span className="text-muted-foreground">#{record.iteration}</span>
                            )}
                            <span className="ml-auto text-muted-foreground tabular-nums">
                              {formatDuration(record.durationMs)}
                            </span>
                          </ActionButton>
                        ))}
                      </div>
                    </div>
                    <DataPair input={run.input} output={run.output} />
                  </div>
                )}
              </TabsContent>
              <TabsContent value="logs" className="execution-tab pretty-scroll">
                <LogPanel logs={visibleLogs} />
                {!visibleLogs.length && (
                  <p className="text-xs text-muted-foreground">
                    {selectedNodeId ? '此节点暂无日志' : '本次执行暂无日志'}
                  </p>
                )}
              </TabsContent>
              {diagnosis && (
                <TabsContent value="diagnose" className="execution-tab pretty-scroll">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold">AI 执行诊断</h3>
                    <ActionButton
                      variant="ghost"
                      size="icon-sm"
                      label="关闭诊断"
                      tooltip="返回运行数据"
                      onClick={onDismissDiagnosis}
                    >
                      <X aria-hidden />
                    </ActionButton>
                  </div>
                  <p className="text-sm leading-6 whitespace-pre-wrap">{diagnosis.explanation}</p>
                  <ul className="list-disc space-y-2 pl-4 text-xs leading-5">
                    {diagnosis.suggestions.map((text, i) => (
                      <li key={i}>{text}</li>
                    ))}
                  </ul>
                </TabsContent>
              )}
            </>
          )}
        </div>
      </Tabs>
    </aside>
  )
}
