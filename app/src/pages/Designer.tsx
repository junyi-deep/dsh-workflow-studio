import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { BrowserScript } from '@/lib/recording'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import {
  addEdge,
  SelectionMode,
  type XYPosition,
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
  ChevronDown,
  Copy,
  Download,
  Ellipsis,
  FileUp,
  GitBranch,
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
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ActionButton } from '@/components/action-button'
import { SkillExportButton } from '@/components/skill-export'
import { ManagedSkillsButton } from '@/components/managed-skills'
import { Button } from '@/components/ui/button'
import { ErrorState, PageLoading } from '@/components/page-state'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useApiData } from '@/hooks/use-api'
import { RefreshCatalog } from './workbench/node-capability'
import { DrawingIssues } from './workbench/DrawingIssues'
import { api, jsonBody, readTextFile } from '@/lib/api'
import { clearWorkspaceBinding, exportDefinition } from '@/lib/workflow'
import type { NodeRun, NodeDefinition, WorkflowNode, WorkflowRecord, WorkflowRun } from '@/lib/types'
import { graphNodeTypes, graphEdgeTypes } from './workbench/nodeTypes'
import { CanvasTools, ConnectionPreview, PropertiesToggle } from './workbench/GraphView'
import { Choice, NodeSettings, Palette, WorkflowSettings } from './workbench/NodeSettings'
import { ExecutionDock } from './workbench/ExecutionDock'
import { useExecution } from './workbench/execution'
import { RunDialog, type RunInput } from './workbench/RunDialog'
import { EnvironmentButton } from './workbench/NodeData'
import { HelpTip } from '@/components/context-help'
import {
  preferRecord,
  autoArrange,
  asDefinition,
  boundaryIds,
  checkConnection,
  drawing,
  inspectDownstream,
  inspectDrawing,
  cardSize,
  names,
  occupiedOutput,
  parseDefinition,
  ports,
  portTitles,
  toEdge,
  type GraphNode,
  type Drawing,
  type Inspection,
  type Definition,
} from './workbench/graph'
import { QuickInsert } from './workbench/QuickInsert'
import {
  copySelection,
  insertNode,
  nextId,
  paletteSplit,
  pasteSelection,
  splitPorts,
  type Placement,
} from './workbench/insert'
import { draftKey, problem, putDraft, useDocument } from './workbench/editor'

const DesignerSession = lazy(() => import('./DesignerSession'))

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
  const route = useLocation()
  const paletteItems = useMemo(
    () => catalog.filter((item) => item.category !== 'browser' || item.type === 'browser-script'),
    [catalog],
  )
  const steps = useMemo(() => paletteItems.filter((item) => item.category !== 'trigger'), [paletteItems])
  const [panel, showPanel] = useState<'settings' | 'session' | null>(() =>
    new URLSearchParams(route.search).has('assistant') ? 'session' : null,
  )
  const editor = useDocument(initial, draftId, panel === 'session')
  const { state, update, save, saving, dirty, base, conflict, recovered, error } = editor
  const { present: doc, revision } = state
  const { nodes, edges, meta } = doc
  const [compact, setCompact] = useState(window.innerWidth < 1060)
  const [palette, showPalette] = useState(
    window.innerWidth >= 1060 && !(window.innerWidth < 1280 && new URLSearchParams(route.search).has('assistant')),
  )
  const [fit, refit] = useState(0)
  const [locked, lock] = useState(false)
  const [selectMode, setSelectMode] = useState(false)
  const [preview, setPreview] = useState<Definition | null>(null)
  const [more, setMore] = useState(false)
  const [starting, setStarting] = useState(false)
  const [checking, setChecking] = useState(false)
  const [report, setReport] = useState<{ revision: number; catalog: NodeDefinition[]; data: Inspection }>()
  const host = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLElement>(null)
  const [placement, setPlacement] = useState<Placement>()
  const [dragging, setDragging] = useState<NodeChange<GraphNode>[]>([])
  const reconnecting = useRef<string | null>(null)
  const clipboard = useRef<{ clip: ReturnType<typeof copySelection>; step: number } | null>(null)
  const file = useRef<HTMLInputElement>(null)
  const selection = nodes.filter((n) => n.selected)
  const anchors = useMemo(() => boundaryIds(nodes), [nodes])
  const editable = selection.filter((n) => !anchors.has(n.id))
  const selected = selection.length === 1 ? selection[0] : undefined
  const selectedEdges = edges.filter((e) => e.selected)
  const edge = selectedEdges.length === 1 ? selectedEdges[0] : undefined
  const canRemove = editable.length > 0 || (!selection.length && !!selectedEdges.length)
  const fresh = !base && !dirty && !recovered
  const content = state.content ?? doc
  const definition = useMemo(() => asDefinition(content), [content])
  const issues = useMemo(() => inspectDrawing(content, catalog), [content, catalog])
  const currentIssues = report?.revision === revision && report.catalog === catalog ? report.data.errors : issues
  const requestedRun = new URLSearchParams(route.search).get('run')
  const runId = base && requestedRun && /^[a-f0-9-]{36}$/i.test(requestedRun) ? requestedRun : ''
  const execution = useExecution(runId)
  const mismatch = !!execution.run && execution.run.workflowId !== base?.id
  const currentRun =
    !dirty && !mismatch && execution.run?.workflowVersion === base?.version ? execution.run : undefined
  const closeRun = useCallback(() => {
    const query = new URLSearchParams(route.search)
    query.delete('run')
    navigate({ pathname: route.pathname, search: query.toString() }, { replace: true })
  }, [navigate, route.pathname, route.search])
  useEffect(() => {
    if (mismatch) {
      toast.error('这次运行属于其他工作流，请从执行中心查看')
      closeRun()
    }
  }, [mismatch, closeRun])
  const records = useMemo(() => {
    const byNode = new Map<string, NodeRun[]>()
    for (const record of currentRun?.nodes ?? []) {
      const items = byNode.get(record.nodeId) ?? []
      items.push(record)
      byNode.set(record.nodeId, items)
    }
    return byNode
  }, [currentRun])
  const marked = useMemo(() => {
    const badIds = new Set(currentIssues.map((issue) => issue.nodeId))
    const categories = new Map(catalog.map((item) => [item.type, item.category]))
    return nodes.map((n) => ({
      ...n,
      deletable: !anchors.has(n.id),
      data: {
        ...n.data,
        record: preferRecord(records.get(n.id) ?? []),
        category: categories.get(n.data.node.type),
        invalid: badIds.has(n.id),
      },
    }))
  }, [nodes, catalog, currentIssues, anchors, records])
  const displayNodes = dragging.length ? applyNodeChanges(dragging, marked) : marked
  // The insertion action belongs to this editor only. Keep callbacks out of
  // the serializable drawing, clipboard, execution inspector and previews.
  const displayEdges =
    edge && !locked && !selection.length
      ? edges.map((item) =>
          item === edge ? { ...item, data: { insert: (screen: XYPosition) => splitEdge(edge, screen) } } : item,
        )
      : edges

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const small = entry.contentRect.width < 860
      setCompact(small)
      if (small) showPalette(false)
    })
    if (host.current) observer.observe(host.current)
    return () => observer.disconnect()
  }, [])

  const hasReturnNode =
    !!route.state?.browserScript &&
    nodes.some((n) => n.id === route.state.browserScript.nodeId && n.data.node.type === 'browser-script')
  // The recorder only passes identifiers back. Resolve the pinned revision on
  // this host and rebind exactly the node that opened it, in a single undo step.
  useEffect(() => {
    const result = route.state?.browserScript
    if (
      !result ||
      typeof result.nodeId !== 'string' ||
      typeof result.scriptId !== 'string' ||
      !Number.isSafeInteger(result.scriptVersion)
    )
      return
    if (!hasReturnNode) {
      toast.error('找不到原节点，脚本已保存，可在节点设置中重新选择。')
      navigate(route.pathname + route.search, { replace: true, state: null })
      return
    }
    const controller = new AbortController()
    const { nodeId, scriptId, scriptVersion } = result
    void api<BrowserScript>('/browser/scripts/' + encodeURIComponent(scriptId) + '?version=' + scriptVersion, {
      signal: controller.signal,
    })
      .then((script) => {
        if (controller.signal.aborted) return
        // Keep the same node selected when undoing the version change.
        update(
          (current) => ({
            ...current,
            edges: current.edges.map(clearSelection),
            nodes: current.nodes.map((n) => ({ ...n, selected: n.id === nodeId })),
          }),
          'view',
        )
        update((current) => ({
          ...current,
          nodes: current.nodes.map((n) => {
            if (n.id !== nodeId || n.data.node.type !== 'browser-script') return n
            const { config } = n.data.node
            const next =
              config.scriptId === scriptId && config.scriptVersion === scriptVersion
                ? config
                : { pageGroup: config.pageGroup || 'default', scriptId, scriptVersion }
            return {
              ...n,
              selected: true,
              data: { ...n.data, node: { ...n.data.node, name: script.name, config: next } },
            }
          }),
        }))
        showPanel('settings')
        refit((v) => v + 1)
        toast.success('已选择「' + script.name + '」v' + scriptVersion + '，可撤销')
      })
      .catch((cause) => {
        if (!controller.signal.aborted) toast.error(problem(cause))
      })
      .finally(() => {
        if (!controller.signal.aborted) navigate(route.pathname + route.search, { replace: true, state: null })
      })
    return () => controller.abort()
  }, [route, navigate, update, hasReturnNode])

  // Never sync incomplete local recovery data.
  const auto =
    !!base &&
    dirty &&
    !conflict &&
    !error &&
    !saving &&
    !dragging.length &&
    !preview &&
    panel !== 'session' &&
    !issues.length &&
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

  function clearRunSelection() {
    showPanel(null)
    update(
      (current) => ({
        ...current,
        nodes: current.nodes.map(clearSelection),
        edges: current.edges.map(clearSelection),
      }),
      'view',
    )
  }

  function focusNode(id: string, configure = true) {
    update(
      (current) => ({
        ...current,
        nodes: current.nodes.map((n) => ({ ...n, selected: n.id === id })),
        edges: current.edges.map(clearSelection),
      }),
      'view',
    )
    if (configure) openProperties()
    const item = nodes.find((n) => n.id === id)
    if (item) {
      const size = cardSize(item.data.node)
      void graph.setCenter(item.position.x + size.width / 2, item.position.y + size.height / 2, {
        zoom: 1,
        duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 160,
      })
    }
  }

  function center() {
    const bounds = stage.current!.getBoundingClientRect()
    return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 }
  }

  function pick(screen: XYPosition, from?: Placement['from'], split?: Edge) {
    if (locked) return
    if (from && !split && rejectOccupied(from)) return
    const at = graph.screenToFlowPosition(screen)
    const point = {
      x: Math.round((at.x - (from && !split ? 0 : 93)) / 12) * 12,
      y: Math.round((at.y - 34) / 12) * 12,
    }
    setPlacement({ point, screen, from, split })
  }

  function splitEdge(edge: Edge, screen = center()) {
    pick(screen, { source: edge.source, sourceHandle: edge.sourceHandle ?? 'default' }, edge)
  }

  function rejectOccupied(from: NonNullable<Placement['from']>) {
    const source = nodes.find((n) => n.id === from.source)?.data.node
    if (!source) return true
    const message = occupiedOutput(source, from.sourceHandle, edges)
    if (!message) return false
    toast.error(message)
    return true
  }

  function selectEdge(id: string) {
    update(
      (current) => ({
        ...current,
        nodes: current.nodes.map(clearSelection),
        edges: current.edges.map((item) => ({ ...item, selected: item.id === id })),
      }),
      'view',
    )
    openProperties()
  }

  function add(item: NodeDefinition, where?: Placement) {
    if (!item.available || locked) {
      toast.info('请先解锁画布或检查节点可用性')
      return
    }
    const point = {
      x: Math.max(-210, ...nodes.map((n) => n.position.x)) + 270,
      y: nodes.at(-1)?.position.y ?? 100,
    }
    const split = where ? where.split : paletteSplit(doc)
    if (where?.from && !split && rejectOccupied(where.from)) {
      setPlacement(undefined)
      return
    }
    let destination: Placement = where ?? { point, screen: center() }
    if (split && !where?.via) {
      const outputs = splitPorts(item, split, nodes, catalog)
      if (outputs.length) {
        const from = { source: split.source, sourceHandle: split.sourceHandle ?? 'default' }
        destination = { ...destination, from, split, via: outputs[0] }
        if (outputs.length > 1) {
          setPlacement({ ...destination, via: undefined, outputs: { item, ports: outputs } })
          return
        }
      }
    }
    const ids = [nextId(item.type), nextId('edge')]
    update((current) => insertNode(current, item, destination, ids))
    setPlacement(undefined)
    if (compact) {
      showPalette(false)
      showPanel(null)
    } else openProperties()
  }

  function paste(clip: ReturnType<typeof copySelection>, step: number) {
    const conflict = inspectDownstream(clip)[0]
    if (conflict) {
      toast.error('无法粘贴 · ' + conflict.message)
      return
    }
    update(pasteSelection(clip, step))
    refit((v) => v + 1)
    if (clip.nodes.length > 1) showPanel(null)
  }

  function duplicate() {
    if (!editable.length || locked) return
    paste(copySelection(editable, edges, doc.fields), 1)
  }

  // React Flow replaces the selection on unmodified clicks. In persistent
  // multi-select mode toggle one card/link against the pre-click snapshot.
  function toggleItem(kind: 'node' | 'edge', id: string) {
    const toggled = <T extends { id: string; selected?: boolean }>(items: T[]) =>
      items.map((item) => (item.id === id ? { ...item, selected: !item.selected } : item))
    update(
      (current) => ({
        ...current,
        nodes: kind === 'node' ? toggled(nodes) : nodes,
        edges: kind === 'edge' ? toggled(edges) : edges,
      }),
      'view',
    )
  }

  function remove() {
    if (locked || (!selection.length && !selectedEdges.length)) return
    if (!canRemove) {
      toast.info('工作流必须保留开始和结束节点')
      return
    }
    const ids = new Set(editable.map((n) => n.id))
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
      const moves = changes.filter((c) => c.type === 'position')
      // A gesture is one edit. Don't serialize, validate or persist each pointer frame.
      if (moves.some((c) => c.dragging) && !locked) {
        setDragging(moves)
        changes = changes.filter((c) => c.type !== 'position')
      } else if (moves.length) setDragging([])
      if (locked) changes = changes.filter((c) => c.type === 'select' || c.type === 'dimensions')
      // Deletion runs through remove() so links and invalid form fields are
      // removed atomically and protected entry/exit nodes cannot be dropped.
      changes = changes.filter((c) => c.type !== 'remove')
      if (!changes.length) return
      update(
        (current) => ({ ...current, nodes: applyNodeChanges(changes, current.nodes) }),
        changes.some((c) => c.type === 'position' && c.position) ? undefined : 'view',
      )
    },
    [update, locked],
  )

  function connectionError(link: Connection, ignore?: string | null) {
    if (
      edges.some(
        (e) =>
          e.id !== ignore &&
          e.source === link.source &&
          e.target === link.target &&
          (e.sourceHandle ?? 'default') === (link.sourceHandle ?? 'default') &&
          (e.targetHandle ?? 'default') === (link.targetHandle ?? 'default'),
      )
    )
      return '这两个端口已连接'
    const source = nodes.find((n) => n.id === link.source)?.data.node
    return (
      checkConnection(link, nodes, catalog) ||
      (source && occupiedOutput(source, link.sourceHandle, edges, ignore)) ||
      ''
    )
  }

  function connect(link: Connection, old?: Edge) {
    if (locked) return false
    const message = connectionError(link, old?.id)
    if (message) {
      toast.error(message)
      return false
    }
    const item = toEdge({
      ...link,
      sourceHandle: link.sourceHandle ?? 'default',
      targetHandle: link.targetHandle ?? 'default',
      id: old?.id ?? nextId('edge'),
      condition: typeof old?.label === 'string' ? old.label : undefined,
    })
    update((current) => ({
      ...current,
      edges: old
        ? current.edges.map((e) => (e.id === old.id ? { ...item, selected: e.selected } : e))
        : addEdge(item, current.edges),
    }))
    return true
  }

  async function importFile(source?: File) {
    if (!source) return
    try {
      const data = clearWorkspaceBinding(parseDefinition(JSON.parse(await readTextFile(source))))
      const draft = crypto.randomUUID()
      putDraft(draftKey('new:' + draft), data, 0)
      navigate('/designer/new?draft=' + draft)
      toast.success('已导入工作流')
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
        if (issues[0].nodeId) focusNode(issues[0].nodeId)
        toast.error(issues[0].message)
        return
      }
      const report = await api<Inspection>('/workflows/validate', {
        method: 'POST',
        ...jsonBody({ definition: parseDefinition(definition) }),
      })
      setReport({ revision, catalog, data: report })
      if (report.valid) toast.success('校验通过 · ' + report.plan.length + ' 个节点')
      else toast.error(report.errors[0]?.message ?? '工作流校验失败')
    } catch (cause) {
      toast.error(problem(cause))
    } finally {
      setChecking(false)
    }
  }

  const quickEntry = useMemo(() => {
    if (
      !base ||
      dirty ||
      base.risks?.length ||
      definition.exampleInput !== undefined ||
      definition.settings.variables?.length ||
      definition.nodes.some(
        (n) =>
          n.bindings?.inputs?.length ||
          ![
            'manual-trigger',
            'end',
            'template',
            'filter',
            'map',
            'parallel',
            'join',
            'delay',
            'json',
            'data-transform',
          ].includes(n.type),
      )
    )
      return
    const entries = definition.nodes.filter((n) => n.type === 'manual-trigger')
    return entries.length === 1 ? entries[0].id : undefined
  }, [base, dirty, definition])

  async function reviewRun(custom = false) {
    if (issues.length) {
      const first = issues[0]
      toast.error(first.message)
      if (first.nodeId) focusNode(first.nodeId)
      return
    }
    try {
      const parsed = parseDefinition(definition)
      if (!custom && quickEntry && !starting) {
        setStarting(true)
        try {
          const inspection = await api<Inspection>('/workflows/validate', {
            method: 'POST',
            ...jsonBody({ definition: parsed }),
          })
          if (!editor.isCurrent()) return
          if (inspection.valid && !inspection.risks?.length && !inspection.warnings.length) {
            await run({
              input: {},
              priority: 0,
              timeoutMs: parsed.settings.maxExecutionMs,
              triggerNodeId: quickEntry,
              confirmRisk: false,
            })
            return
          }
        } finally {
          setStarting(false)
        }
      }
      setPreview(parsed)
    } catch (cause) {
      toast.error(problem(cause))
    }
  }

  function saveDrawing() {
    const invalid = issues.find((issue) => issue.code === 'ORPHAN_NODE' || issue.code === 'MULTIPLE_DOWNSTREAM')
    if (invalid?.nodeId) {
      focusNode(invalid.nodeId)
      toast.error(invalid.message)
      return
    }
    void save()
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
      setPreview(null)
      clearRunSelection()
      refit((value) => value + 1)
      navigate('/designer/' + saved.id + '?run=' + result.id, { replace: true })
    } catch (cause) {
      if (await editor.checkConflict(cause)) {
        setPreview(null)
        return
      }
      throw cause
    }
  }

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (
        document.querySelector('[role="dialog"]:not([data-state="closed"])') ||
        event.isComposing ||
        event.defaultPrevented
      )
        return
      const command = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      if (command && key === 's') {
        event.preventDefault()
        saveDrawing()
        return
      }
      if (
        (event.target as HTMLElement).closest(
          'input, textarea, select, [contenteditable], [role=textbox], [role=combobox], [role=menu], [role=listbox], .graph-assistant, .execution-dock, .monaco-editor',
        )
      )
        return
      if (event.altKey || dragging.length) return
      if (command && key === 'a') {
        event.preventDefault()
        update(
          (current) => ({
            ...current,
            nodes: current.nodes.map((n) => ({ ...n, selected: true })),
            edges: current.edges.map(clearSelection),
          }),
          'view',
        )
        showPanel(null)
        return
      }
      if (command && key === 'c' && selection.length && !window.getSelection()?.toString()) {
        event.preventDefault()
        clipboard.current = editable.length ? { clip: copySelection(editable, edges, doc.fields), step: 0 } : null
        if (clipboard.current)
          toast.success(
            '已复制 ' + editable.length + ' 个节点、' + clipboard.current.clip.edges.length + ' 条连线',
          )
        else toast.info('请选择开始和结束以外的节点')
        return
      }
      if (key === 'escape') {
        setSelectMode(false)
        showPanel(null)
        if (compact) showPalette(false)
        update(
          (current) => ({
            ...current,
            nodes: current.nodes.map(clearSelection),
            edges: current.edges.map(clearSelection),
          }),
          'view',
        )
      }
      if (locked) return
      if (!command && key === 'a' && !event.repeat) {
        event.preventDefault()
        pick(center())
        return
      }
      if (command && key === 'v' && clipboard.current) {
        event.preventDefault()
        paste(clipboard.current.clip, ++clipboard.current.step)
        return
      }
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
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  })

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
          <span className="graph-save-state sr-only" aria-live="polite" data-saved={!dirty && !!base}>
            {saving ? '正在保存' : dirty ? '尚未保存' : base ? '已保存' : ''}
          </span>
        </div>
        <div className="graph-actions graph-skill-actions">
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="撤销"
            tooltip="撤销上次修改（⌘/Ctrl Z）"
            disabled={locked || !state.past.length}
            onClick={editor.undo}
          >
            <Undo2 aria-hidden />
          </ActionButton>
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="重做"
            tooltip="恢复撤销的修改（⌘/Ctrl Shift Z）"
            disabled={locked || !state.future.length}
            onClick={editor.redo}
          >
            <Redo2 aria-hidden />
          </ActionButton>
          <Popover open={more} onOpenChange={setMore}>
            <PopoverTrigger asChild>
              <ActionButton variant="ghost" size="icon-sm" label="更多工作流操作" tooltip="导入、导出或安装 Skill">
                <Ellipsis aria-hidden />
              </ActionButton>
            </PopoverTrigger>
            {more && (
              <PopoverContent
                aria-label="工作流操作"
                align="end"
                className="grid w-44 gap-1 p-1 [&_button]:justify-start"
              >
                <ActionButton
                  variant="ghost"
                  size="sm"
                  label="导入工作流"
                  tooltip="从 JSON 打开新工作流"
                  onClick={() => {
                    setMore(false)
                    file.current?.click()
                  }}
                >
                  <FileUp aria-hidden />
                  导入工作流
                </ActionButton>
                <ActionButton
                  variant="ghost"
                  size="sm"
                  label="导出工作流"
                  tooltip="下载脱敏的工作流 JSON"
                  onClick={() => {
                    setMore(false)
                    exportDefinition(definition)
                  }}
                >
                  <Download aria-hidden />
                  导出工作流
                </ActionButton>
                <SkillExportButton
                  source={{ definition }}
                  blocked={Object.keys(doc.fields).length ? '请先修正尚未完成的节点参数' : undefined}
                />
                <ManagedSkillsButton
                  initial={base ? [{ kind: 'workflow', id: base.id, version: base.version }] : []}
                  blocked={
                    saving
                      ? '请等待工作流保存完成'
                      : conflict
                        ? '工作流已在其他地方修改'
                        : !base || dirty || editor.incomplete || editor.localError
                          ? '请先保存工作流，再安装为 Skill'
                          : undefined
                  }
                />
              </PopoverContent>
            )}
          </Popover>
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
            label="DSH 会话"
            tooltip="打开 DSH 原生会话，引用节点或进行 AI 编排"
            aria-pressed={panel === 'session'}
            onClick={() => {
              if (compact) showPalette(false)
              else if (panel !== 'session') refit((v) => v + 1)
              showPanel(panel === 'session' ? null : 'session')
            }}
          >
            <Sparkles aria-hidden />
            <span className="graph-word">DSH 会话</span>
          </ActionButton>
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="手动保存"
            tooltip="保存工作流（⌘/Ctrl S）"
            loading={saving}
            disabled={!!conflict}
            onClick={saveDrawing}
          >
            <Save aria-hidden />
          </ActionButton>
          <ActionButton
            className="graph-primary"
            size="sm"
            label="运行"
            tooltip={quickEntry ? '使用默认输入直接运行' : '检查输入后运行'}
            loading={starting}
            disabled={saving || !!conflict}
            onClick={() => void reviewRun()}
          >
            <Play aria-hidden />
            <span>运行</span>
          </ActionButton>
          {quickEntry && (
            <ActionButton
              label="带参数运行"
              tooltip="设置本次输入、优先级或超时"
              variant="ghost"
              size="icon-sm"
              disabled={starting || saving || !!conflict}
              onClick={() => void reviewRun(true)}
            >
              <ChevronDown aria-hidden />
            </ActionButton>
          )}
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
          工作流已在其他地方修改。
          <Button size="sm" variant="outline" disabled={saving} onClick={() => void editor.useRemote()}>
            使用最新内容
          </Button>
          {recovered && editor.incomplete ? (
            <Button size="sm" variant="outline" onClick={editor.clearRecovery}>
              已核对缺失的内容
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
      ) : recovered && editor.incomplete ? (
        <div className="graph-notice" role="alert">
          部分敏感内容或无效参数未能恢复，请核对后再保存。
          <Button size="sm" variant="outline" onClick={editor.clearRecovery}>
            已核对
          </Button>
        </div>
      ) : null}
      {(error || editor.localError) && !conflict && (
        <div className="graph-notice" role="alert">
          {error || (dirty ? '无法在本机备份修改，请检查参数或浏览器存储空间。' : '已保存，本机备份清理失败。')}
          {editor.review && error && (
            <Button size="sm" variant="outline" disabled={saving} onClick={() => void save('pause')}>
              保存并暂停相关自动化
            </Button>
          )}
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
        {palette && <Palette catalog={steps} add={add} error={catalogError} close={() => showPalette(false)} />}
        <section
          className="graph-stage"
          aria-label="工作流无限画布"
          ref={stage}
          onDoubleClick={(event) => {
            if (!selectMode && (event.target as Element).matches('.react-flow__pane'))
              pick({ x: event.clientX, y: event.clientY })
          }}
        >
          <ReactFlow<GraphNode, Edge>
            nodes={displayNodes}
            edges={displayEdges}
            nodeTypes={graphNodeTypes}
            edgeTypes={graphEdgeTypes}
            onNodesChange={changeNodes}
            onEdgesChange={(changes) =>
              update(
                (current) => ({ ...current, edges: applyEdgeChanges(changes, current.edges) }),
                changes.some((c) => c.type === 'remove') ? undefined : 'view',
              )
            }
            connectionLineComponent={ConnectionPreview}
            onConnect={connect}
            isValidConnection={(link) =>
              !locked &&
              !connectionError(
                { ...link, sourceHandle: link.sourceHandle ?? null, targetHandle: link.targetHandle ?? null },
                reconnecting.current,
              )
            }
            onConnectEnd={(event, state) => {
              if (locked || state.isValid || !state.fromHandle || !state.fromNode) return
              if (state.toHandle && state.toNode) {
                if (state.fromHandle.type === state.toHandle.type) return
                const from = state.fromHandle.type === 'source' ? state.fromHandle : state.toHandle
                const to = state.fromHandle.type === 'source' ? state.toHandle : state.fromHandle
                const message = connectionError(
                  {
                    source: from.nodeId,
                    sourceHandle: from.id ?? null,
                    target: to.nodeId,
                    targetHandle: to.id ?? null,
                  },
                  reconnecting.current,
                )
                if (message) toast.error(message)
                return
              }
              if (reconnecting.current) return
              const cursor = 'changedTouches' in event ? event.changedTouches[0] : event
              if (
                state.fromHandle.type !== 'source' ||
                !cursor ||
                !document.elementFromPoint(cursor.clientX, cursor.clientY)?.matches('.react-flow__pane')
              )
                return
              pick(
                { x: cursor.clientX, y: cursor.clientY },
                { source: state.fromNode.id, sourceHandle: state.fromHandle.id ?? 'default' },
              )
            }}
            onReconnectStart={(_, edge) => {
              reconnecting.current = edge.id
            }}
            onReconnectEnd={() => {
              reconnecting.current = null
            }}
            onReconnect={(old, link) => connect(link, old)}
            onPaneContextMenu={(event) => {
              if (locked) return
              event.preventDefault()
              pick({ x: event.clientX, y: event.clientY })
            }}
            onEdgeDoubleClick={(event, edge) =>
              !selectMode && splitEdge(edge, { x: event.clientX, y: event.clientY })
            }
            onNodeContextMenu={(event, node) => {
              // macOS translates Control + primary click to a context-menu event.
              if (!event.ctrlKey) return
              event.preventDefault()
              toggleItem('node', node.id)
              if (panel === 'settings') showPanel(null)
            }}
            onEdgeContextMenu={(event, item) => {
              if (!event.ctrlKey) return
              event.preventDefault()
              toggleItem('edge', item.id)
              if (panel === 'settings') showPanel(null)
            }}
            onNodeClick={(event, node) => {
              if (selectMode) toggleItem('node', node.id)
              else if (!event.metaKey && !event.ctrlKey && !event.shiftKey) {
                if (!runId && panel !== 'session') openProperties()
                if (selection.length > 1)
                  update(
                    (current) => ({
                      ...current,
                      nodes: current.nodes.map((n) => ({ ...n, selected: n.id === node.id })),
                      edges: current.edges.map(clearSelection),
                    }),
                    'view',
                  )
              } else if (panel === 'settings') showPanel(null)
            }}
            onEdgeClick={(event, item) => {
              if (selectMode) toggleItem('edge', item.id)
              else if (event.metaKey || event.ctrlKey || event.shiftKey || compact) showPanel(null)
              else openProperties()
            }}
            onSelectionStart={() => window.getSelection()?.removeAllRanges()}
            onSelectionEnd={() => {
              window.getSelection()?.removeAllRanges()
              if (panel === 'settings') showPanel(null)
              update((current) => {
                const selectedIds = new Set(current.nodes.filter((n) => n.selected).map((n) => n.id))
                return {
                  ...current,
                  edges: current.edges.map((e) =>
                    selectedIds.has(e.source) && selectedIds.has(e.target) ? e : clearSelection(e),
                  ),
                }
              }, 'view')
            }}
            onPaneClick={() => {
              if (panel !== 'session') showPanel(null)
            }}
            onDrop={(event) => {
              event.preventDefault()
              const type = event.dataTransfer.getData('application/dsh-node')
              const item = catalog.find((item) => item.type === type)
              if (item && item.category !== 'trigger') {
                const screen = { x: event.clientX, y: event.clientY }
                const at = graph.screenToFlowPosition(screen)
                add(item, { screen, point: { x: at.x - 93, y: at.y - 34 } })
              }
            }}
            onDragOver={(event) => {
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
            }}
            onNodeDoubleClick={(_, item) => !selectMode && focusNode(item.id)}
            nodesDraggable={!locked && !selectMode}
            nodesConnectable={!locked && !selectMode}
            edgesReconnectable={!locked && !selectMode}
            data-multi={selectMode}
            reconnectRadius={9}
            zoomOnDoubleClick={false}
            selectionMode={SelectionMode.Partial}
            deleteKeyCode={null}
            multiSelectionKeyCode={['Meta', 'Control']}
            selectionKeyCode="Shift"
            panOnDrag={!selectMode}
            selectionOnDrag={selectMode}
            snapToGrid
            snapGrid={[12, 12]}
            fitView
            fitViewOptions={{ padding: 0.18, maxZoom: 1.15 }}
            minZoom={0.1}
            maxZoom={2.5}
          >
            <CanvasTools
              count={nodes.length}
              selectMode={selectMode}
              selectedCount={selection.length}
              toggleMode={() => {
                setSelectMode(!selectMode)
                if (panel === 'settings') showPanel(null)
              }}
              onArrange={(limit, partial) => {
                if (locked) return
                update((current) => autoArrange(current, limit, partial))
                refit((v) => v + 1)
              }}
              compact={compact}
              locked={locked}
              toggleLock={() => lock(!locked)}
              fitToken={fit}
            />
          </ReactFlow>
          {placement && (
            <QuickInsert
              placement={placement}
              nodes={nodes}
              catalog={paletteItems}
              insert={(item, via) => add(item, { ...placement, via })}
              back={() => setPlacement({ ...placement, outputs: undefined })}
              close={() => setPlacement(undefined)}
            />
          )}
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
            {!locked && (
              <ActionButton
                label="快速添加节点"
                tooltip="在画布中心添加节点（A）"
                variant="outline"
                className="graph-float-button"
                size="icon-sm"
                onClick={() => pick(center())}
              >
                <Plus aria-hidden />
              </ActionButton>
            )}
            <EnvironmentButton
              doc={doc}
              locked={locked}
              save={(variables) =>
                update((current) => ({
                  ...current,
                  meta: { ...current.meta, settings: { ...current.meta.settings, variables } },
                }))
              }
            />
            {(selection.length > 0 || selectedEdges.length > 0) && (
              <div className="graph-tools">
                {selection.length > 1 && (
                  <span className="canvas-chosen-count" role="status">
                    已选 {selection.length} 个节点
                  </span>
                )}
                {selection.length > 0 && (
                  <ActionButton
                    variant="ghost"
                    size="icon-sm"
                    label="复制所选节点"
                    tooltip={editable.length ? '复制所选步骤和内部连线（⌘/Ctrl D）' : '开始和结束节点无需复制'}
                    disabled={locked || !editable.length}
                    onClick={duplicate}
                  >
                    <Copy aria-hidden />
                  </ActionButton>
                )}
                {edge && !selection.length && panel !== 'settings' && (
                  <ActionButton
                    label="连线设置"
                    tooltip="设置连线条件或插入节点"
                    variant="ghost"
                    size="icon-sm"
                    onClick={openProperties}
                  >
                    <Settings2 aria-hidden />
                  </ActionButton>
                )}
                <ActionButton
                  variant="ghost"
                  size="icon-sm"
                  label="删除所选节点与连线"
                  tooltip={canRemove ? '删除选中项，保留开始和结束（Delete）' : '开始和结束节点不可删除'}
                  disabled={locked || !canRemove}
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
                  添加开始节点后，可在触发方式中设置定时或事件。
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
            <DrawingIssues
              issues={currentIssues}
              locate={(id) => (id ? focusNode(id) : void check())}
              canDelete={(id) => !locked && !anchors.has(id)}
              remove={(id) => {
                if (locked || anchors.has(id) || edges.some((e) => e.source === id || e.target === id)) return
                update((current) => ({
                  ...current,
                  nodes: current.nodes.filter((n) => n.id !== id),
                  fields: Object.fromEntries(
                    Object.entries(current.fields).filter(([key]) => !key.startsWith(id + '/')),
                  ),
                }))
                if (selected?.id === id) showPanel(null)
              }}
            />
          )}
        </section>
        {panel && (
          <aside
            className={'graph-properties ' + (panel === 'session' ? 'graph-assistant' : '')}
            aria-label={panel === 'session' ? 'DSH 会话' : '配置面板'}
          >
            <div className="panel-title">
              <h2>
                {panel === 'session' ? 'DSH 会话' : selected ? '节点配置' : edge ? '连线配置' : '工作流设置'}
              </h2>
              {panel !== 'session' && (selected || edge) && (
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
              {panel === 'session' ? (
                <Suspense fallback={<PageLoading />}>
                  <DesignerSession
                    key={JSON.stringify([
                      base?.id,
                      definition.settings.workspaceId,
                      definition.settings.sessionId,
                    ])}
                    draftSessionKey={editor.draftSessionKey}
                    canvas={definition}
                    focusedId={selected?.id}
                    generate={!base && (fresh || !nodes.length)}
                    workflowId={base?.id}
                    version={base?.version}
                    onApply={(next: Definition) => {
                      const parsed = drawing(parseDefinition(next))
                      const conflict = inspectDownstream(parsed)[0]
                      if (conflict) throw new Error(conflict.message)
                      update(() => parsed)
                      refit((v) => v + 1)
                    }}
                  />
                </Suspense>
              ) : selected ? (
                <>
                  {!locked && selected.data.node.type.endsWith('-trigger') && (
                    <div className="px-3 pb-3">
                      <p className="mb-1.5 text-xs text-muted-foreground">触发方式</p>
                      <Choice
                        title="触发方式"
                        options={catalog
                          .filter((item) => item.available && item.category === 'trigger')
                          .map((item) => [item.type, names[item.type] || item.name])}
                        value={selected.data.node.type}
                        set={(type) => {
                          const trigger = catalog.find((item) => item.type === type)
                          if (!trigger || type === selected.data.node.type) return
                          update((current) => ({
                            ...current,
                            fields: Object.fromEntries(
                              Object.entries(current.fields).filter(([key]) => !key.startsWith(selected.id + '/')),
                            ),
                            nodes: current.nodes.map((item) => {
                              if (item.id !== selected.id) return item
                              const node = item.data.node
                              const name = node.name === names[node.type] ? names[type] || trigger.name : node.name
                              return {
                                ...item,
                                data: {
                                  ...item.data,
                                  node: {
                                    ...node,
                                    name,
                                    type,
                                    config: structuredClone(trigger.defaultConfig),
                                    risk: trigger.risk,
                                  },
                                },
                              }
                            }),
                          }))
                        }}
                      />
                      <details className="mt-2 text-xs">
                        <summary
                          data-tip="为其他启动方式添加独立的触发节点"
                          className="cursor-pointer text-muted-foreground"
                        >
                          添加独立入口
                        </summary>
                        <p className="my-2">每个入口单独启动一次运行。共用下游时可能重复执行。</p>
                        {catalog
                          .filter((item) => item.category === 'trigger' && item.available)
                          .map((item) => (
                            <Button
                              key={item.type}
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                add(item, {
                                  point: { x: selected.position.x, y: selected.position.y + 128 },
                                  screen: center(),
                                })
                              }
                            >
                              {names[item.type] || item.name}
                            </Button>
                          ))}
                      </details>
                    </div>
                  )}
                  <NodeSettings
                    canLeave={
                      !saving && !editor.localError && !editor.incomplete && !Object.keys(doc.fields).length
                    }
                    key={selected.id + '/' + selected.data.node.type}
                    doc={doc}
                    node={selected.data.node}
                    update={update}
                    definition={catalog.find((item) => item.type === selected.data.node.type)}
                    workflowId={base?.id}
                  />
                  {!locked && selected.data.node.type !== 'end' && (
                    <AddConnection
                      key={'connection-' + selected.id}
                      node={selected.data.node}
                      doc={doc}
                      connect={connect}
                      selectEdge={selectEdge}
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
                      disabled={locked}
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
                  <ActionButton
                    variant="outline"
                    size="sm"
                    label="插入节点"
                    tooltip="保留连线条件，在两端之间插入节点"
                    disabled={locked}
                    onClick={() => splitEdge(edge)}
                  >
                    <Plus aria-hidden />
                    插入节点
                  </ActionButton>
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
      {runId && !mismatch && (
        <ExecutionDock
          key={runId}
          id={runId}
          execution={execution}
          selectedNodeId={selected?.id}
          onSelectNode={(id) => (id ? focusNode(id, false) : clearRunSelection())}
          onClose={closeRun}
        />
      )}
      <footer className="graph-footer">
        <span>
          {nodes.length} 个节点 · {edges.length} 条连线
        </span>
        {base?.enabled && <span>自动触发已开启</span>}
        {runId && execution.run && !compact && (
          <span>
            {currentRun
              ? '单击查看节点运行，双击编辑'
              : '画布已更改，底部显示 v' + execution.run.workflowVersion + ' 的运行记录'}
          </span>
        )}
        <span className="ml-auto flex items-center gap-1">
          <HelpTip
            label="画布快捷操作"
            text="选中连线后点 ＋ 插入，双击空白处添加。Shift 拖动框选，Ctrl 或 ⌘ 配合 C / V 复制粘贴，Delete 删除。"
          />
        </span>
      </footer>
      {preview && (
        <RunDialog
          definition={preview}
          dirty={dirty || !base}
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
  selectEdge,
}: {
  node: WorkflowNode
  doc: Drawing
  connect: (link: Connection) => boolean
  selectEdge: (id: string) => void
}) {
  const [adding, setAdding] = useState(false)
  const [chosen, setSource] = useState('')
  const [target, setTarget] = useState('')
  const outgoing = doc.edges.filter((e) => e.source === node.id)
  const available = ports(node).filter((port) => !occupiedOutput(node, port, outgoing))
  const sourceHandle = available.includes(chosen) ? chosen : available[0]
  const targetsById = new Map(doc.nodes.map((n) => [n.id, n.data.node.name]))
  const options = doc.nodes.filter((n) => n.id !== node.id && !n.data.node.type.endsWith('-trigger'))
  const targets = options.flatMap((n) => {
    const entry: [string, string][] = [[n.id + '/default', n.data.node.name]]
    if (['for', 'loop', 'while'].includes(n.data.node.type))
      entry.push([n.id + '/next', n.data.node.name + ' · 回边'])
    return entry
  })
  if (!targets.length && !outgoing.length) return null
  return (
    <div className="graph-fields border-t">
      {!!outgoing.length && (
        <div className="space-y-1">
          <div className="flex items-center gap-1 text-xs font-medium">
            下游连线
            <HelpTip
              label="下游连线说明"
              text="点击连线可插入节点或断开。每个普通出口只能连接一个下游，按条件分流用「条件判断」，同时执行用「并行处理」。"
            />
          </div>
          {outgoing.map((link) => {
            const handle = link.sourceHandle || 'default'
            const label = (portTitles[handle] || handle) + ' → ' + (targetsById.get(link.target) || link.target)
            return (
              <ActionButton
                key={link.id}
                size="sm"
                variant="ghost"
                label={'编辑连线 · ' + label}
                tooltip={label + ' · 选择此连线，插入节点或断开'}
                className="w-full justify-start"
                onClick={() => selectEdge(link.id)}
              >
                <GitBranch aria-hidden />
                <span className="truncate">{label}</span>
              </ActionButton>
            )
          })}
        </div>
      )}
      {!sourceHandle || !targets.length ? null : !adding ? (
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
            options={available.map((port) => [port, portTitles[port] || port])}
            value={sourceHandle}
            set={setSource}
          />
          <Choice title="目标输入" options={targets} value={target} set={setTarget} />
          <Button
            disabled={!target}
            size="sm"
            onClick={() => {
              const [id, targetHandle] = target.split('/')
              if (connect({ source: node.id, sourceHandle, target: id, targetHandle })) {
                setTarget('')
                setAdding(false)
              }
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
      <RefreshCatalog.Provider value={() => catalog.refresh(true)}>
        <Editor
          initial={record.data}
          draftId={draftId}
          catalog={catalog.data ?? []}
          catalogError={catalog.error?.message}
        />
      </RefreshCatalog.Provider>
    </ReactFlowProvider>
  )
}

export default function Designer() {
  const { id = 'new' } = useParams()
  const [query] = useSearchParams()
  const draftId = id === 'new' && query.get('draft') ? 'new:' + query.get('draft') : id
  return <LoadEditor key={draftId} id={id} draftId={draftId} />
}
