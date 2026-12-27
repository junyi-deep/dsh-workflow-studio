import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import {
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type NodeChange,
} from '@xyflow/react'
import {
  CheckCircle2,
  Copy,
  Download,
  FileUp,
  GitBranch,
  History,
  PanelLeftOpen,
  Play,
  Plus,
  Redo2,
  Save,
  Settings2,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { ActionButton } from '@/components/action-button'
import { Button } from '@/components/ui/button'
import { ErrorState, PageLoading } from '@/components/page-state'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useApiData } from '@/hooks/use-api'
import { api, downloadText, jsonBody, readTextFile } from '@/lib/api'
import { redactDefinition } from '@/lib/workflow'
import type { NodeDefinition, WorkflowNode, WorkflowRecord, WorkflowRun } from '@/lib/types'
import { graphNodeTypes } from './workbench/nodeTypes'
import { CanvasTools, PropertiesToggle } from './workbench/GraphView'
import { Choice, NodeSettings, Palette, WorkflowSettings } from './workbench/NodeSettings'
import { RunDialog, type RunInput } from './workbench/RunDialog'
import {
  autoArrange,
  asDefinition,
  checkConnection,
  drawing,
  inspectDrawing,
  names,
  parseDefinition,
  ports,
  toEdge,
  type GraphNode,
  type Drawing,
  type Inspection,
  type Definition,
} from './workbench/graph'
import { draftKey, problem, putDraft, useDocument } from './workbench/editor'

const CopilotPanel = lazy(() => import('./Copilot').then((module) => ({ default: module.CopilotPanel })))

function nextId(type: string) {
  return type.replace(/[^a-zA-Z0-9]/g, '_') + '_' + crypto.randomUUID().slice(0, 8)
}
const clearSelection = <T extends { selected?: boolean }>(item: T) =>
  item.selected ? { ...item, selected: false } : item

function Editor({
  initial,
  draftId,
  catalog,
  catalogError,
}: {
  initial: WorkflowRecord | null
  draftId: string
  catalog: NodeDefinition[]
  catalogError?: string
}) {
  const navigate = useNavigate()
  const graph = useReactFlow<GraphNode>()
  const editor = useDocument(initial, draftId)
  const { state, update, save, saving, dirty, base, conflict, recovered, error } = editor
  const { present: doc, revision } = state
  const { nodes, edges, meta } = doc
  const [compact, setCompact] = useState(window.innerWidth < 1060)
  const [palette, showPalette] = useState(window.innerWidth >= 1060)
  const [panel, showPanel] = useState<'settings' | 'copilot' | null>(null)
  const [fit, refit] = useState(0)
  const [locked, lock] = useState(false)
  const [preview, setPreview] = useState<Definition | null>(null)
  const [checking, setChecking] = useState(false)
  const [report, setReport] = useState<{ revision: number; data: Inspection }>()
  const host = useRef<HTMLDivElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const selection = nodes.filter((n) => n.selected)
  const selected = selection.length === 1 ? selection[0] : undefined
  const selectedEdges = edges.filter((e) => e.selected)
  const edge = selectedEdges.length === 1 ? selectedEdges[0] : undefined
  const definition = useMemo(() => asDefinition(doc), [doc])
  const issues = useMemo(() => inspectDrawing(doc, catalog), [doc, catalog])
  const currentIssues = report?.revision === revision ? report.data.errors : issues
  const badIds = new Set(currentIssues.map((issue) => issue.nodeId))
  const categories = new Map(catalog.map((item) => [item.type, item.category]))
  const displayNodes = nodes.map((n) => ({
    ...n,
    data: { ...n.data, category: categories.get(n.data.node.type), invalid: badIds.has(n.id) },
  }))

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const small = entry.contentRect.width < 860
      setCompact(small)
      if (small) showPalette(false)
    })
    if (host.current) observer.observe(host.current)
    return () => observer.disconnect()
  }, [])

  // Only synchronize stable, already saved drafts. Publishing is a separate user action.
  const auto =
    !!base &&
    !base.enabled &&
    dirty &&
    !conflict &&
    !recovered &&
    !error &&
    !saving &&
    !preview &&
    !issues.length &&
    !editor.localError &&
    !editor.incomplete
  useEffect(() => {
    if (!auto) return
    const timer = window.setTimeout(() => void save('auto'), 2600)
    return () => window.clearTimeout(timer)
  }, [auto, revision, save])

  function openProperties() {
    if (compact) showPalette(false)
    showPanel('settings')
  }

  function focusNode(id: string) {
    update(
      (current) => ({
        ...current,
        nodes: current.nodes.map((n) => ({ ...n, selected: n.id === id })),
        edges: current.edges.map(clearSelection),
      }),
      'view',
    )
    openProperties()
    const item = nodes.find((n) => n.id === id)
    if (item) void graph.setCenter(item.position.x + 90, item.position.y + 36, { zoom: 1, duration: 150 })
  }

  function add(item: NodeDefinition, point?: { x: number; y: number }) {
    if (!item.available || locked) {
      toast.info('请先解锁画布或检查节点可用性')
      return
    }
    const position = point ?? {
      x: Math.max(-210, ...nodes.map((n) => n.position.x)) + 270,
      y: nodes.at(-1)?.position.y ?? 100,
    }
    const node: WorkflowNode = {
      id: nextId(item.type),
      name: names[item.type] || item.name,
      type: item.type,
      position,
      config: structuredClone(item.defaultConfig),
      timeoutMs: 30000,
      retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' },
      onError: 'fail',
      risk: item.risk,
    }
    update((current) => ({
      ...current,
      nodes: [
        ...current.nodes.map(clearSelection),
        { id: node.id, data: { node }, type: 'workflow', position, selected: true },
      ],
      edges: current.edges.map(clearSelection),
    }))
    if (compact) {
      showPalette(false)
      showPanel(null)
    } else openProperties()
  }

  function duplicate() {
    if (!selection.length || locked) return
    const ids = new Map(selection.map((item) => [item.id, nextId(item.data.node.type)]))
    const copies = selection.map((item) => {
      const id = ids.get(item.id)!
      const position = { x: item.position.x + 32, y: item.position.y + 96 }
      const node = { ...structuredClone(item.data.node), id, name: item.data.node.name + ' 副本', position }
      return { ...item, id, position, data: { node }, selected: true }
    })
    const copiedEdges = edges
      .filter((e) => ids.has(e.source) && ids.has(e.target))
      .map((e) => ({
        ...e,
        id: nextId('edge'),
        source: ids.get(e.source)!,
        target: ids.get(e.target)!,
        selected: false,
      }))
    update((current) => ({
      ...current,
      nodes: [...current.nodes.map(clearSelection), ...copies],
      edges: [...current.edges.map(clearSelection), ...copiedEdges],
    }))
  }

  function remove() {
    if (locked || (!selection.length && !selectedEdges.length)) return
    const ids = new Set(selection.map((n) => n.id))
    update((current) => ({
      ...current,
      nodes: current.nodes.filter((n) => !ids.has(n.id)),
      fields: Object.fromEntries(Object.entries(current.fields).filter(([key]) => !ids.has(key.split('/')[0]))),
      edges: current.edges.filter((e) => !e.selected && !ids.has(e.source) && !ids.has(e.target)),
    }))
    showPanel(null)
  }

  const changeNodes = useCallback(
    (changes: NodeChange<GraphNode>[]) => {
      const moves = changes.filter((c) => c.type === 'position' && c.position)
      update(
        (current) => ({ ...current, nodes: applyNodeChanges(changes, current.nodes) }),
        moves.length ? 'drag' : 'view',
      )
    },
    [update],
  )

  function connect(link: Connection) {
    const message = checkConnection(link, nodes, catalog)
    if (message) {
      toast.error(message)
      return
    }
    if (locked) return
    const item = toEdge({
      ...link,
      sourceHandle: link.sourceHandle ?? 'default',
      targetHandle: link.targetHandle ?? 'default',
      id: nextId('edge'),
    })
    update((current) => ({ ...current, edges: addEdge(item, current.edges) }))
  }

  async function importFile(source?: File) {
    if (!source) return
    try {
      const data = parseDefinition(JSON.parse(await readTextFile(source)))
      const draft = crypto.randomUUID()
      putDraft(draftKey('new:' + draft), data, 0)
      navigate('/designer/new?draft=' + draft)
      toast.success('已在独立草稿中打开，请检查后保存')
    } catch (cause) {
      toast.error('导入失败 · ' + problem(cause))
    } finally {
      if (file.current) file.current.value = ''
    }
  }

  async function check() {
    setChecking(true)
    try {
      if (issues.length) {
        toast.error(issues[0].message)
        return
      }
      const report = await api<Inspection>('/workflows/validate', {
        method: 'POST',
        ...jsonBody({ definition: parseDefinition(definition) }),
      })
      setReport({ revision, data: report })
      if (report.valid) toast.success('校验通过 · ' + report.plan.length + ' 个节点')
      else toast.error(report.errors[0]?.message ?? '工作流校验失败')
    } catch (cause) {
      toast.error(problem(cause))
    } finally {
      setChecking(false)
    }
  }

  function reviewRun() {
    if (issues.length) {
      const first = issues[0]
      toast.error(first.message)
      if (first.nodeId) focusNode(first.nodeId)
      return
    }
    try {
      setPreview(parseDefinition(definition))
    } catch (cause) {
      toast.error(problem(cause))
    }
  }

  async function run(input: RunInput) {
    const saved = dirty || !base ? await save() : base
    if (!saved) {
      setPreview(null)
      return
    }
    try {
      const result = await api<WorkflowRun>('/workflows/' + saved.id + '/run', {
        method: 'POST',
        ...jsonBody({ ...input, expectedVersion: saved.version }),
      })
      navigate('/executions/' + result.id)
    } catch (cause) {
      if (await editor.checkConflict(cause)) {
        setPreview(null)
        return
      }
      toast.error(problem(cause))
      throw cause
    }
  }

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"]') || event.isComposing || event.defaultPrevented) return
      const command = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      if (command && key === 's') {
        event.preventDefault()
        void save()
        return
      }
      if ((event.target as HTMLElement).closest('input, textarea, [contenteditable=true], [role=combobox]')) return
      if (command && key === 'z') {
        event.preventDefault()
        if (event.shiftKey) editor.redo()
        else editor.undo()
      }
      if (command && key === 'y') {
        event.preventDefault()
        editor.redo()
      }
      if (command && key === 'd' && selection.length) {
        event.preventDefault()
        duplicate()
      }
      if (['delete', 'backspace'].includes(key)) {
        event.preventDefault()
        remove()
      }
      if (key === 'escape') {
        showPanel(null)
        if (compact) showPalette(false)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  })

  const status = saving
    ? '正在保存…'
    : editor.localError
      ? '草稿未保存'
      : error
        ? '未保存'
        : dirty
          ? auto
            ? '草稿 · 将自动保存'
            : '本地草稿'
          : base
            ? '已保存 · v' + base.version
            : '新草稿'

  return (
    <div className="graph-workspace" ref={host}>
      <header className="graph-bar">
        <div className="graph-document">
          <GitBranch size={16} aria-hidden />
          <Input
            aria-label="工作流名称"
            value={meta.name}
            placeholder="工作流名称"
            className="graph-name"
            onChange={(e) => {
              const name = e.target.value
              update((current) => ({ ...current, meta: { ...current.meta, name } }), 'name')
            }}
          />
          <span className="graph-save-state" aria-live="polite">
            {status}
          </span>
        </div>
        <div className="graph-actions">
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="撤销"
            tooltip="撤销上次修改（⌘/Ctrl Z）"
            disabled={!state.past.length}
            onClick={editor.undo}
          >
            <Undo2 aria-hidden />
          </ActionButton>
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="重做"
            tooltip="恢复撤销的修改（⌘/Ctrl Shift Z）"
            disabled={!state.future.length}
            onClick={editor.redo}
          >
            <Redo2 aria-hidden />
          </ActionButton>
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="导入工作流"
            tooltip="将 JSON 作为独立草稿打开"
            onClick={() => file.current?.click()}
          >
            <FileUp aria-hidden />
          </ActionButton>
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="导出工作流"
            tooltip="下载脱敏的工作流 JSON"
            onClick={() =>
              downloadText(
                (meta.name || 'workflow') + '.json',
                JSON.stringify(redactDefinition(definition), null, 2),
              )
            }
          >
            <Download aria-hidden />
          </ActionButton>
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="版本历史"
            tooltip="比较与恢复历史版本"
            disabled={!base}
            onClick={() => navigate('/versions?workflowId=' + base?.id)}
          >
            <History aria-hidden />
          </ActionButton>
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="检查工作流"
            loading={checking}
            tooltip="校验节点、参数和连线"
            onClick={() => void check()}
          >
            <CheckCircle2 aria-hidden />
          </ActionButton>
          <PropertiesToggle
            active={panel === 'settings'}
            toggle={() => (panel === 'settings' ? showPanel(null) : openProperties())}
          />
          <span className="graph-rule" />
          <ActionButton
            variant="ghost"
            size="sm"
            label="AI 助手"
            tooltip="在画布旁打开 Copilot"
            aria-pressed={panel === 'copilot'}
            onClick={() => {
              if (compact) showPalette(false)
              showPanel(panel === 'copilot' ? null : 'copilot')
            }}
          >
            <Sparkles aria-hidden />
            <span className="graph-word">AI 助手</span>
          </ActionButton>
          <ActionButton
            variant="outline"
            size="sm"
            label="手动保存"
            tooltip="保存新版本（⌘/Ctrl S）"
            loading={saving}
            disabled={!!conflict}
            onClick={() => void save()}
          >
            <Save aria-hidden />
            <span>保存</span>
          </ActionButton>
          <ActionButton
            className="graph-primary"
            size="sm"
            label="运行"
            tooltip="检查输入和执行版本后运行"
            disabled={saving || !!conflict}
            onClick={reviewRun}
          >
            <Play aria-hidden />
            <span>运行</span>
          </ActionButton>
        </div>
        <input
          type="file"
          ref={file}
          accept=".json,application/json"
          hidden
          aria-label="导入工作流 JSON"
          onChange={(e) => void importFile(e.target.files?.[0])}
        />
      </header>
      {conflict ? (
        <div role="alert" className="graph-notice">
          远端已更新到 v{conflict.version}，请先处理版本差异。
          <Button size="sm" variant="outline" disabled={saving} onClick={() => void editor.useRemote()}>
            采用远端版本
          </Button>
          {recovered && editor.incomplete ? (
            <Button size="sm" variant="outline" onClick={editor.clearRecovery}>
              已核对脱敏草稿
            </Button>
          ) : (
            dirty && (
              <>
                <Button size="sm" variant="outline" disabled={saving} onClick={() => void save('copy')}>
                  另存为副本
                </Button>
                <Button size="sm" variant="outline" disabled={saving} onClick={() => void save('overwrite')}>
                  保留本地并覆盖
                </Button>
              </>
            )
          )}
        </div>
      ) : recovered ? (
        <div className="graph-notice">
          {editor.incomplete
            ? '已恢复本地草稿。敏感内容或无效字段未保留，请核对。'
            : draftId.startsWith('new:')
              ? '已导入独立草稿，保存前不会启用。'
              : '已恢复本地草稿，请核对修改。'}
          <Button size="sm" variant="outline" onClick={editor.clearRecovery}>
            继续编辑
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void editor.useRemote()}>
            {base ? '放弃草稿' : '清空草稿'}
          </Button>
        </div>
      ) : (
        base?.enabled && (
          <div className="graph-notice">自动触发已开启。保存更改将停用触发，请在工作流库重新启用。</div>
        )
      )}
      {(error || editor.localError) && !conflict && (
        <div className="graph-notice" role="alert">
          {error || '当前草稿无法写入浏览器。请检查参数、存储空间或导出备份。'}
        </div>
      )}
      <div className="graph-body">
        {compact && (palette || panel) && (
          <div
            className="graph-shade"
            onClick={() => {
              showPalette(false)
              showPanel(null)
            }}
          />
        )}
        {palette && <Palette catalog={catalog} add={add} error={catalogError} close={() => showPalette(false)} />}
        <section className="graph-stage" aria-label="工作流无限画布">
          <ReactFlow<GraphNode, Edge>
            nodes={displayNodes}
            edges={edges}
            nodeTypes={graphNodeTypes}
            onNodesChange={changeNodes}
            onEdgesChange={(changes) =>
              update(
                (current) => ({ ...current, edges: applyEdgeChanges(changes, current.edges) }),
                changes.some((c) => c.type === 'remove') ? undefined : 'view',
              )
            }
            onConnect={connect}
            onNodeClick={() => openProperties()}
            onEdgeClick={() => openProperties()}
            onPaneClick={() => {
              if (panel !== 'copilot') showPanel(null)
            }}
            onDrop={(event) => {
              event.preventDefault()
              const type = event.dataTransfer.getData('application/dsh-node')
              const item = catalog.find((item) => item.type === type)
              if (item) add(item, graph.screenToFlowPosition({ x: event.clientX - 90, y: event.clientY - 34 }))
            }}
            onDragOver={(event) => {
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
            }}
            onNodeDoubleClick={(_, item) => focusNode(item.id)}
            nodesDraggable={!locked}
            nodesConnectable={!locked}
            edgesReconnectable={false}
            deleteKeyCode={null}
            multiSelectionKeyCode={['Meta', 'Control']}
            selectionKeyCode="Shift"
            panOnDrag
            snapToGrid
            snapGrid={[12, 12]}
            fitView
            fitViewOptions={{ padding: 0.18, maxZoom: 1.15 }}
            minZoom={0.1}
            maxZoom={2.5}
          >
            <CanvasTools
              count={nodes.length}
              onArrange={() => {
                update(autoArrange)
                refit((v) => v + 1)
              }}
              compact={compact}
              locked={locked}
              toggleLock={() => lock(!locked)}
              fitToken={fit}
            />
          </ReactFlow>
          <div className="graph-float">
            {!palette && (
              <ActionButton
                className="graph-float-button"
                variant="outline"
                size="sm"
                label="展开节点库"
                tooltip="浏览和添加节点"
                onClick={() => {
                  if (compact) showPanel(null)
                  showPalette(true)
                }}
              >
                <PanelLeftOpen aria-hidden />
                节点库
              </ActionButton>
            )}
            {(selection.length > 0 || edge) && (
              <div className="graph-tools">
                {selection.length > 0 && (
                  <ActionButton
                    variant="ghost"
                    size="icon-sm"
                    label="复制所选节点"
                    tooltip="复制所选节点和内部连线（⌘/Ctrl D）"
                    disabled={locked}
                    onClick={duplicate}
                  >
                    <Copy aria-hidden />
                  </ActionButton>
                )}
                <ActionButton
                  variant="ghost"
                  size="icon-sm"
                  label="删除所选节点与连线"
                  tooltip="删除选中项（Delete）"
                  disabled={locked}
                  onClick={remove}
                >
                  <Trash2 aria-hidden />
                </ActionButton>
              </div>
            )}
          </div>
          {!nodes.length && (
            <div className="graph-empty">
              <div className="max-w-xs text-center">
                <span className="graph-start">
                  <GitBranch aria-hidden />
                </span>
                <h2 className="text-base font-semibold">添加第一个节点</h2>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  从节点库拖入节点，或从手动触发开始。
                </p>
                <ActionButton
                  className="mt-4"
                  variant="outline"
                  size="sm"
                  label="添加手动触发"
                  tooltip="在画布中放入手动触发节点"
                  onClick={() => {
                    const start = catalog.find((n) => n.type === 'manual-trigger')
                    if (start) add(start)
                    else showPalette(true)
                  }}
                >
                  <Plus aria-hidden />
                  手动触发
                </ActionButton>
              </div>
            </div>
          )}
          {!!currentIssues.length && nodes.length > 0 && (
            <div className="graph-warning">
              <Button
                variant="outline"
                size="sm"
                onClick={() => (currentIssues[0].nodeId ? focusNode(currentIssues[0].nodeId) : void check())}
              >
                <span className="truncate">
                  {currentIssues.length} 项待处理 · {currentIssues[0].message}
                </span>
              </Button>
            </div>
          )}
        </section>
        {panel && (
          <aside
            className={'graph-properties ' + (panel === 'copilot' ? 'graph-assistant' : '')}
            aria-label={panel === 'copilot' ? 'AI 助手' : '配置面板'}
          >
            <div className="panel-title">
              <h2>{panel === 'copilot' ? 'Copilot' : selected ? '节点配置' : edge ? '连线配置' : '工作流设置'}</h2>
              {panel !== 'copilot' && (selected || edge) && (
                <ActionButton
                  label="工作流设置"
                  tooltip="配置分类、说明和并发等选项"
                  className="ml-auto"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() =>
                    update(
                      (current) => ({
                        ...current,
                        nodes: current.nodes.map(clearSelection),
                        edges: current.edges.map(clearSelection),
                      }),
                      'view',
                    )
                  }
                >
                  <Settings2 aria-hidden />
                </ActionButton>
              )}
              <ActionButton
                label="关闭面板"
                tooltip="收起右侧面板"
                variant="ghost"
                size="icon-sm"
                onClick={() => showPanel(null)}
              >
                <X aria-hidden />
              </ActionButton>
            </div>
            <div className="pretty-scroll min-h-0 flex-1 overflow-auto">
              {panel === 'copilot' ? (
                <Suspense fallback={<PageLoading />}>
                  <CopilotPanel
                    definition={nodes.length ? definition : undefined}
                    workflowId={base?.id}
                    version={base?.version}
                    onApply={(next: Definition) => {
                      const parsed = parseDefinition(next)
                      update(() => drawing(parsed))
                      refit((v) => v + 1)
                    }}
                  />
                </Suspense>
              ) : selected ? (
                <>
                  <NodeSettings
                    key={selected.id}
                    doc={doc}
                    node={selected.data.node}
                    update={update}
                    definition={catalog.find((item) => item.type === selected.data.node.type)}
                    workflowId={base?.id}
                  />
                  {!locked && (
                    <AddConnection
                      key={'connection-' + selected.id}
                      node={selected.data.node}
                      doc={doc}
                      connect={connect}
                    />
                  )}
                </>
              ) : edge ? (
                <div className="graph-fields">
                  <p className="text-xs">
                    {nodes.find((n) => n.id === edge.source)?.data.node.name} →{' '}
                    {nodes.find((n) => n.id === edge.target)?.data.node.name}
                  </p>
                  <label className="space-y-2 text-xs">
                    连线条件
                    <Textarea
                      className="graph-json"
                      aria-label="连线条件"
                      placeholder="例如 input.status == 200"
                      value={String(edge.label ?? '')}
                      onChange={(e) => {
                        const value = e.target.value
                        update(
                          (current) => ({
                            ...current,
                            edges: current.edges.map((item) =>
                              item.id === edge.id ? { ...item, label: value } : item,
                            ),
                          }),
                          'edge-' + edge.id,
                        )
                      }}
                    />
                  </label>
                  <Button variant="outline" size="sm" disabled={locked} onClick={remove}>
                    删除连线
                  </Button>
                </div>
              ) : (
                <WorkflowSettings doc={doc} update={update} id={base?.id} />
              )}
            </div>
          </aside>
        )}
      </div>
      <footer className="graph-footer">
        <span>
          {nodes.length} 个节点 · {edges.length} 条连线
        </span>
        <span>{base?.enabled ? '自动触发已开启' : '自动触发已停用'}</span>
        <span className="ml-auto hidden lg:block">拖动画布平移 · Shift + 拖动框选 · 滚轮缩放</span>
      </footer>
      {preview && (
        <RunDialog
          definition={preview}
          dirty={dirty || !base}
          version={base?.version ?? 0}
          run={run}
          close={() => setPreview(null)}
          locate={focusNode}
        />
      )}
    </div>
  )
}

function AddConnection({
  node,
  doc,
  connect,
}: {
  node: WorkflowNode
  doc: Drawing
  connect: (link: Connection) => void
}) {
  const [adding, setAdding] = useState(false)
  const [sourceHandle, setSource] = useState(ports(node)[0])
  const [target, setTarget] = useState('')
  const options = doc.nodes.filter((n) => n.id !== node.id && !n.data.node.type.endsWith('-trigger'))
  const targets = options.flatMap((n) => {
    const entry: [string, string][] = [[n.id + '/default', n.data.node.name]]
    if (['for', 'loop', 'while'].includes(n.data.node.type))
      entry.push([n.id + '/next', n.data.node.name + ' · 回边'])
    return entry
  })
  if (!targets.length) return null
  return (
    <div className="graph-fields border-t">
      {!adding ? (
        <ActionButton
          label="添加连线"
          tooltip="选择输出端口和目标节点建立连线"
          variant="outline"
          size="sm"
          onClick={() => setAdding(true)}
        >
          <Plus aria-hidden />
          添加连线
        </ActionButton>
      ) : (
        <>
          <Choice
            title="输出端口"
            options={ports(node).map((port) => [port, port])}
            value={sourceHandle}
            set={setSource}
          />
          <Choice title="目标输入" options={targets} value={target} set={setTarget} />
          <Button
            disabled={!target}
            size="sm"
            onClick={() => {
              const [id, targetHandle] = target.split('/')
              connect({ source: node.id, sourceHandle, target: id, targetHandle })
              setAdding(false)
            }}
          >
            连接节点
          </Button>
        </>
      )}
    </div>
  )
}

function LoadEditor({ id, draftId }: { id: string; draftId: string }) {
  const record = useApiData<WorkflowRecord | null>(() =>
    id === 'new' ? Promise.resolve(null) : api('/workflows/' + id),
  )
  const catalog = useApiData<NodeDefinition[]>(() => api('/nodes'))
  if (record.loading || catalog.loading)
    return (
      <div className="p-5">
        <PageLoading />
      </div>
    )
  if (record.error)
    return (
      <div className="p-5">
        <ErrorState message={record.error.message} retry={() => void record.refresh()} />
      </div>
    )
  return (
    <ReactFlowProvider>
      <Editor
        initial={record.data}
        draftId={draftId}
        catalog={catalog.data ?? []}
        catalogError={catalog.error?.message}
      />
    </ReactFlowProvider>
  )
}

export default function Designer() {
  const { id = 'new' } = useParams()
  const [query] = useSearchParams()
  const draftId = id === 'new' && query.get('draft') ? 'new:' + query.get('draft') : id
  return <LoadEditor key={draftId} id={id} draftId={draftId} />
}
