import { useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { ReactFlow, ReactFlowProvider, useReactFlow, type Edge } from '@xyflow/react'
import {
  ArrowLeft,
  Bot,
  CirclePause,
  CirclePlay,
  Crosshair,
  Download,
  FileText,
  Pencil,
  RotateCcw,
  Square,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { ActionButton } from '@/components/action-button'
import { ErrorState, PageLoading } from '@/components/page-state'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useApiData } from '@/hooks/use-api'
import { api, downloadText, jsonBody } from '@/lib/api'
import { formatDuration, formatFullDate, stateLabels } from '@/lib/format'
import type { NodeDefinition, NodeRun, WorkflowRun } from '@/lib/types'
import { graphNodeTypes, graphEdgeTypes } from './workbench/nodeTypes'
import { CanvasTools } from './workbench/GraphView'
import { Choice } from './workbench/NodeSettings'
import { DataPair, LogPanel, NodeDetails } from './workbench/ExecutionDetails'
import { drawing, preferRecord, type GraphNode } from './workbench/graph'
import { markdown, readLogs, terminal, useExecution } from './workbench/execution'
import { problem } from './workbench/editor'

type Control = 'pause' | 'resume' | 'cancel' | 'retry' | 'retry-from'
type Insight = { explanation: string; suggestions: string[] }
function Inspector({ id }: { id: string }) {
  const navigate = useNavigate()
  const flow = useReactFlow<GraphNode, Edge>()
  const { run, version, logs, error, refresh } = useExecution(id)
  const catalog = useApiData<NodeDefinition[]>(() => api('/nodes'))
  const [selectedId, setSelectedId] = useState('')
  const [tab, setTab] = useState('nodes')
  const [busy, setBusy] = useState('')
  const [retry, setRetry] = useState<{ nodeId?: string }>()
  const [diagnosis, setDiagnosis] = useState<Insight>()
  const selected = run?.nodes.find((node) => node.id === selectedId) ?? preferRecord(run?.nodes ?? [])
  const categories = useMemo(() => new Map(catalog.data?.map((n) => [n.type, n.category])), [catalog.data])
  const graph = useMemo(() => {
    if (!version || !run) return { nodes: [], edges: [] }
    const { nodes, edges } = drawing(version.definition)
    const records = new Map<string, NodeRun[]>()
    for (const node of run.nodes) {
      const list = records.get(node.nodeId) ?? []
      list.push(node)
      records.set(node.nodeId, list)
    }
    const result = nodes.map((n) => ({
      ...n,
      selected: n.id === selected?.nodeId,
      data: {
        ...n.data,
        inspect: true,
        category: categories.get(n.data.node.type),
        record: n.id === selected?.nodeId ? selected : preferRecord(records.get(n.id) ?? []),
      },
    }))
    const executed = new Set(run.nodes.filter((n) => n.state !== 'SKIPPED').map((n) => n.nodeId))
    return {
      nodes: result,
      edges: edges.map((edge) => {
        const active = executed.has(edge.source) && executed.has(edge.target)
        return {
          ...edge,
          style: active ? { stroke: 'var(--graph-accent)', strokeWidth: 1.8 } : { strokeDasharray: '4 4' },
          animated:
            active &&
            run.state === 'RUNNING' &&
            run.nodes.some((n) => n.nodeId === edge.target && n.state === 'RUNNING'),
        }
      }),
    }
  }, [run, version, selected, categories])

  async function control(action: Control, nodeId?: string) {
    setBusy(action)
    try {
      const next = await api<WorkflowRun>('/runs/' + id + '/' + action, {
        method: 'POST',
        ...(nodeId ? jsonBody({ nodeId }) : {}),
      })
      setRetry(undefined)
      if (next?.id && next.id !== id) navigate('/executions/' + next.id)
      else refresh()
    } catch (cause) {
      toast.error(problem(cause))
    } finally {
      setBusy('')
    }
  }
  async function exportRun(kind: 'json' | 'md') {
    if (!run || !version) return
    setBusy(kind)
    try {
      const current = await api<WorkflowRun>('/runs/' + id)
      const complete = await readLogs(id, logs)
      const content =
        kind === 'json'
          ? JSON.stringify({ workflow: version.definition, run: current, logs: complete }, null, 2)
          : markdown(current, version, complete)
      downloadText('run-' + id + '.' + kind, content, kind === 'json' ? 'application/json' : 'text/markdown')
    } catch (cause) {
      toast.error(problem(cause))
    } finally {
      setBusy('')
    }
  }

  async function diagnose() {
    setBusy('ai')
    setDiagnosis(undefined)
    try {
      setDiagnosis(
        await api<Insight>('/copilot/debug', {
          method: 'POST',
          ...jsonBody({ runId: id, nodeId: selected?.nodeId }),
        }),
      )
      setTab('diagnose')
    } catch (cause) {
      toast.error(problem(cause))
    } finally {
      setBusy('')
    }
  }
  if (error)
    return (
      <div className="p-5">
        <ErrorState message={error} retry={refresh} />
      </div>
    )
  if (!run || !version)
    return (
      <div className="p-5">
        <PageLoading />
      </div>
    )
  const selectedNode = version.definition.nodes.find((n) => n.id === selected?.nodeId)
  const waiting = run.nodes.find((n) => n.state === 'WAITING')
  const failure = run.nodes.find((n) => n.state === 'FAILED')
  function focusRecord(record: NodeRun) {
    setSelectedId(record.id)
    setTab('nodes')
    void flow.fitView({
      nodes: [{ id: record.nodeId }],
      padding: 0.25,
      maxZoom: 1.1,
      duration: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 240,
    })
  }
  const list: [string, string][] = run.nodes.map((n) => {
    const def = version.definition.nodes.find((item) => item.id === n.nodeId)
    return [n.id, `${def?.name || n.nodeId} · 迭代 ${n.iteration} · ${stateLabels[n.state]}`]
  })
  const attempts = run.nodes.reduce((sum, node) => sum + node.attempt, 0)
  return (
    <div className="graph-workspace inspector">
      <header className="graph-bar">
        <div className="graph-document">
          <ActionButton
            label="返回执行中心"
            tooltip="查看全部执行记录"
            size="icon-sm"
            variant="ghost"
            onClick={() => navigate('/executions')}
          >
            <ArrowLeft aria-hidden />
          </ActionButton>
          <h2 className="min-w-0 truncate text-sm font-semibold">{version.definition.name}</h2>
          <span className="graph-save-state">v{run.workflowVersion}</span>
          <StatusBadge state={run.state} />
        </div>
        <div className="graph-actions">
          {!terminal(run) && (
            <>
              {run.state === 'PAUSED' ? (
                <ActionButton
                  size="sm"
                  variant="outline"
                  disabled={!!busy}
                  label="恢复执行"
                  tooltip="从暂停处继续"
                  onClick={() => void control('resume')}
                >
                  <CirclePlay aria-hidden />
                  恢复
                </ActionButton>
              ) : (
                run.state !== 'WAITING' && (
                  <ActionButton
                    size="sm"
                    variant="outline"
                    disabled={!!busy}
                    label="暂停执行"
                    tooltip="暂停此执行"
                    onClick={() => void control('pause')}
                  >
                    <CirclePause aria-hidden />
                    暂停
                  </ActionButton>
                )
              )}
              <ActionButton
                size="sm"
                variant="outline"
                disabled={!!busy}
                label="取消执行"
                tooltip="结束当前执行及待运行节点"
                onClick={() => void control('cancel')}
              >
                <Square aria-hidden />
                取消
              </ActionButton>
            </>
          )}
          {['FAILED', 'CANCELLED'].includes(run.state) && (
            <ActionButton
              size="sm"
              variant="outline"
              disabled={!!busy}
              label="重试执行"
              tooltip="用原始版本和输入重新运行全部节点"
              onClick={() => setRetry({})}
            >
              <RotateCcw aria-hidden />
              重试
            </ActionButton>
          )}
          <ActionButton
            size="sm"
            variant="outline"
            label="AI 诊断执行"
            tooltip="根据执行版本、节点和日志分析原因"
            loading={busy === 'ai'}
            disabled={!!busy}
            onClick={() => void diagnose()}
          >
            <Bot aria-hidden />
            AI 诊断
          </ActionButton>
          <ActionButton
            size="icon-sm"
            variant="ghost"
            label="导出 JSON"
            tooltip="导出本次执行、脱敏配置与完整日志"
            disabled={!!busy}
            onClick={() => void exportRun('json')}
          >
            <Download aria-hidden />
          </ActionButton>
          <ActionButton
            size="icon-sm"
            variant="ghost"
            label="导出 Markdown"
            tooltip="下载 Markdown 执行报告"
            disabled={!!busy}
            onClick={() => void exportRun('md')}
          >
            <FileText aria-hidden />
          </ActionButton>
          <ActionButton
            size="sm"
            variant="ghost"
            label="打开设计器"
            tooltip="在设计器打开工作流当前版本"
            onClick={() => navigate('/designer/' + run.workflowId)}
          >
            <Pencil aria-hidden />
            编辑
          </ActionButton>
        </div>
      </header>
      <div className="execution-stats">
        <span>
          创建时间 <strong>{formatFullDate(run.createdAt)}</strong>
        </span>
        <span>
          耗时 <strong>{formatDuration(run.durationMs)}</strong>
        </span>
        <span>
          节点记录 <strong>{run.nodes.length}</strong>
        </span>
        <span>
          尝试次数 <strong>{attempts}</strong>
        </span>
        <span className="ml-auto truncate font-mono">{id}</span>
      </div>
      {(run.error || (failure && run.state === 'FAILED')) && (
        <div className="graph-notice" role="alert">
          <span className="min-w-0 max-h-24 overflow-auto break-all">{run.error || failure?.error}</span>
          {failure && (
            <ActionButton
              className="shrink-0"
              variant="outline"
              size="sm"
              label="定位失败节点"
              tooltip="居中查看失败节点、错误和尝试记录"
              onClick={() => focusRecord(failure)}
            >
              <Crosshair aria-hidden />
              定位失败节点
            </ActionButton>
          )}
        </div>
      )}
      {run.state === 'WAITING' && waiting && (
        <div className="graph-notice">
          等待{waiting.nodeType === 'human-approval' ? '人工审批' : '外部信号'} · {waiting.nodeId}
          <Button size="sm" variant="outline" onClick={() => focusRecord(waiting)}>
            前往处理
          </Button>
        </div>
      )}
      <div className="graph-body">
        <section className="graph-stage" aria-label="节点执行状态画布">
          <ReactFlow<GraphNode, Edge>
            nodes={graph.nodes}
            edges={graph.edges}
            nodeTypes={graphNodeTypes}
            edgeTypes={graphEdgeTypes}
            onNodeClick={(_, n) => {
              if (!n.data.record) {
                toast.info('该节点尚无运行记录')
                return
              }
              setSelectedId(n.data.record.id)
              setTab('nodes')
            }}
            nodesDraggable={false}
            nodesConnectable={false}
            deleteKeyCode={null}
            fitView
            fitViewOptions={{ padding: 0.18, maxZoom: 1.15 }}
            minZoom={0.1}
            maxZoom={2.5}
          >
            <CanvasTools count={graph.nodes.length} />
          </ReactFlow>
        </section>
        <aside className="execution-details">
          <Tabs className="h-full gap-0" value={tab} onValueChange={setTab}>
            <TabsList className="mx-3 mt-3 w-auto shrink-0">
              <TabsTrigger value="nodes">节点 I/O</TabsTrigger>
              <TabsTrigger value="run">执行 I/O</TabsTrigger>
              <TabsTrigger value="logs">日志</TabsTrigger>
              {diagnosis && <TabsTrigger value="diagnose">诊断</TabsTrigger>}
            </TabsList>
            <TabsContent value="nodes" className="execution-tab pretty-scroll">
              {selected ? (
                <>
                  <Choice
                    title="选择节点运行"
                    options={list}
                    value={selected.id}
                    set={(id) => {
                      const record = run.nodes.find((n) => n.id === id)
                      if (record) focusRecord(record)
                    }}
                  />
                  <NodeDetails
                    key={selected.id}
                    node={selected}
                    definition={selectedNode}
                    category={categories.get(selected.nodeType)}
                    retry={
                      run.state === 'FAILED' && selected.state === 'FAILED'
                        ? () => setRetry({ nodeId: selected.nodeId })
                        : undefined
                    }
                    waiting={run.state === 'WAITING'}
                    done={refresh}
                  />
                </>
              ) : (
                <p className="text-xs text-muted-foreground">等待第一个节点开始执行…</p>
              )}
            </TabsContent>
            <TabsContent value="run" className="execution-tab pretty-scroll">
              {run.parentRunId && (
                <Button size="sm" variant="outline" onClick={() => navigate('/executions/' + run.parentRunId)}>
                  打开父流程执行
                </Button>
              )}
              <DataPair input={run.input} output={run.output} />
            </TabsContent>
            <TabsContent value="logs" className="execution-tab pretty-scroll">
              <LogPanel logs={logs} />
            </TabsContent>
            {diagnosis && (
              <TabsContent value="diagnose" className="execution-tab pretty-scroll">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold">AI 执行诊断</h3>
                  <ActionButton
                    variant="ghost"
                    size="icon-sm"
                    label="关闭诊断"
                    tooltip="返回节点面板"
                    onClick={() => {
                      setDiagnosis(undefined)
                      setTab('nodes')
                    }}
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
          </Tabs>
        </aside>
      </div>
      <Dialog
        open={!!retry}
        onOpenChange={(open) => {
          if (!open && !busy) setRetry(undefined)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{retry?.nodeId ? '从失败节点续跑？' : '重新执行整个工作流？'}</DialogTitle>
            <DialogDescription>
              将使用 v{run.workflowVersion} 创建新执行。
              {retry?.nodeId ? '已完成的上游节点将复用原结果。' : '所有节点都会重新运行。'}
              请核对可能重复的请求与写入操作。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={!!busy} onClick={() => setRetry(undefined)}>
              取消
            </Button>
            <Button
              disabled={!!busy}
              onClick={() => void control(retry?.nodeId ? 'retry-from' : 'retry', retry?.nodeId)}
            >
              {retry?.nodeId ? '确认续跑' : '确认重试'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export default function ExecutionInspector() {
  const { id = '' } = useParams()
  return (
    <ReactFlowProvider key={id}>
      <Inspector id={id} />
    </ReactFlowProvider>
  )
}
