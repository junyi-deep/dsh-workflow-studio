import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes } from 'react'
import {
  Background,
  BaseEdge,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  getBezierPath,
  useReactFlow,
  useStore,
  useUpdateNodeInternals,
  type Node,
  type Edge,
  type EdgeProps,
  type NodeProps,
  type XYPosition,
} from '@xyflow/react'
import {
  Activity,
  Camera,
  CheckSquare,
  CircleStop,
  Copy,
  Clock,
  FileSearch,
  Globe2,
  Keyboard,
  ListChecks,
  LockKeyhole,
  Maximize,
  Minus,
  Mouse,
  MousePointer2,
  MousePointerClick,
  Play,
  Plus,
  ScanText,
  TextCursorInput,
  Trash2,
  type LucideIcon,
} from 'lucide-react'
import { ActionButton } from '@/components/action-button'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  actions,
  operationTitle,
  needsSecret,
  stepError,
  type Operation,
  type RecorderStep,
} from '@/lib/recording'
import './workbench/workbench.css'
import './workbench/canvas.css'
import { CanvasActions } from './workbench/CanvasActions'
import { useRecordingSelection } from './workbench/use-recording-selection'

const icons: Record<Operation, LucideIcon> = {
  navigate: Globe2,
  click: MousePointer2,
  'double-click': MousePointerClick,
  fill: TextCursorInput,
  type: Keyboard,
  select: ListChecks,
  check: CheckSquare,
  wait: Clock,
  scroll: Mouse,
  screenshot: Camera,
  'extract-text': ScanText,
  'extract-elements': FileSearch,
}
const width = 192
const height = 72
const spacingX = width + 76
const spacingY = height + 72

// A recording is sequential. Fold long recordings back and forth without crossing edges.
function point(index: number, columns: number) {
  const row = Math.floor(index / columns)
  const col = index % columns
  return { x: (row % 2 ? columns - 1 - col : col) * spacingX, y: row * spacingY }
}
function indexAt(position: XYPosition, columns: number) {
  const col = Math.max(0, Math.min(columns - 1, Math.round(position.x / spacingX)))
  const row = Math.max(0, Math.round(position.y / spacingY))
  return row * columns + (row % 2 ? columns - 1 - col : col)
}
function caption(step: RecorderStep) {
  if (needsSecret(step)) return '回放时输入敏感值'
  if (typeof step.value === 'string' && /\{\{\s*input\./.test(step.value)) return step.value
  if (step.locator) return String(step.locator.options?.name ?? step.locator.value)
  if (step.operation === 'wait') return step.value + ' 毫秒'
  if (step.operation === 'scroll') return step.value + ' 像素'
  if (step.operation === 'screenshot') return '保存页面图像'
  return step.url?.replace(/^https?:\/\//, '') || '请填写网址'
}
type Add = (index: number, action: Operation) => void
type MenuProps = { index: number; onAdd: Add; edge?: boolean; disabled?: boolean }
function AddMenu({ index, onAdd, edge, disabled }: MenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          disabled={disabled}
          variant={edge ? 'default' : 'outline'}
          size={edge ? 'icon-sm' : 'sm'}
          className={edge ? 'flow-insert rec-insert' : ''}
          aria-label={edge ? '在连线中插入操作' : '添加操作'}
          data-tip={edge ? '选择要插入的第 ' + (index + 1) + ' 步' : '在脚本末尾添加一步'}
        >
          <Plus aria-hidden />
          {!edge && '添加操作'}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={edge ? 'center' : 'start'}
        className="rec-add-menu"
        onClick={(event) => event.stopPropagation()}
      >
        {(Object.keys(actions) as Operation[]).map((key) => {
          const Icon = icons[key]
          return (
            <DropdownMenuItem
              key={key}
              onSelect={() => onAdd(index, key)}
              data-tip={'在第 ' + (index + 1) + ' 步插入「' + actions[key] + '」'}
            >
              <Icon aria-hidden />
              {actions[key]}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
type StepNode = Node<{ step?: RecorderStep; index: number; incoming?: Position; outgoing?: Position }, 'recording'>
type StepLink = Edge<MenuProps, 'sequence'>
const RecordingNode = memo(function RecordingNode({ id, data, selected }: NodeProps<StepNode>) {
  const { step, index, incoming, outgoing } = data
  const start = index === 0
  const Icon = step
    ? needsSecret(step)
      ? LockKeyhole
      : (icons[step.operation as Operation] ?? MousePointer2)
    : start
      ? Play
      : CircleStop
  const update = useUpdateNodeInternals()
  useLayoutEffect(() => {
    update(id)
  }, [id, incoming, outgoing, update])
  const issue = step && stepError(step)
  return (
    <div className="graph-card rec-node" data-selected={selected} data-invalid={!!issue} data-boundary={!step}>
      {incoming && <Handle position={incoming} type="target" isConnectable={false} />}
      <span
        className="graph-icon"
        data-kind={step ? (['wait', 'scroll'].includes(step.operation) ? 'control' : 'browser') : 'trigger'}
      >
        <Icon aria-hidden />
      </span>
      <div className="min-w-0">
        <div className="graph-card-title truncate">{step ? operationTitle(step) : start ? '开始' : '结束'}</div>
        <div className="graph-card-caption truncate">
          {step ? issue || caption(step) : start ? '浏览器脚本' : '完成脚本'}
        </div>
      </div>
      {step && <span className="rec-index">{String(index).padStart(2, '0')}</span>}
      {outgoing && <Handle position={outgoing} type="source" isConnectable={false} data-output="default" />}
    </div>
  )
})
const Sequence = memo(function Sequence(props: EdgeProps<StepLink>) {
  const [path, x, y] = getBezierPath(props)
  const zoom = useStore((s) => s.transform[2])
  return (
    <>
      <g className="flow-link">
        <path d={path} className="flow-glow" />
        <BaseEdge id={props.id} path={path} markerEnd={props.markerEnd} interactionWidth={26} />
        <path className="flow-pulse flow-trail" d={path} pathLength={100} />
        <path className="flow-pulse" d={path} pathLength={100} />
      </g>
      {props.selected && props.data && (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan rec-edge-menu"
            onClick={(event) => event.stopPropagation()}
            style={{
              transform: 'translate(-50%, -50%) translate(' + x + 'px,' + y + 'px) scale(' + 1 / zoom + ')',
            }}
          >
            <AddMenu {...props.data} edge />
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  )
})
const nodeTypes = { recording: RecordingNode }
const edgeTypes = { sequence: Sequence }

type Props = {
  preview?: boolean
  steps: RecorderStep[]
  selected: string
  recording: boolean
  disabled: boolean
  select: (id: string) => void
  add: Add
  remove: (id: string) => void
  replace: (next: RecorderStep[]) => void
  move: (id: string, offset: number) => void
}

function Board(props: Props) {
  const { preview, steps, selected, recording, disabled, add, move } = props
  const host = useRef<HTMLDivElement>(null)
  const { marked, chosen, link, choose, click, erase, duplicate, active, canBatch, toggle } =
    useRecordingSelection(host, props)
  const selecting = useRef<Set<string> | null>(null)
  const [layout, setLayout] = useState<{ limit: number }>()
  const [drag, setDrag] = useState<{ id: string; position: XYPosition }>()
  const [motion, setMotion] = useState(() => localStorage.getItem('studio:flow-motion') !== 'off')
  const [reduce, setReduce] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
  const graph = useReactFlow<StepNode, StepLink>()
  const w = useStore((state) => state.width)
  const h = useStore((state) => state.height)
  const zoom = useStore((state) => state.transform[2])
  const count = steps.length + 2
  const cols = Math.min(count, layout ? layout.limit || count : Math.max(1, Math.floor((w + 28) / spacingX)))
  const duration = reduce ? 0 : 160
  const current = steps.findIndex((step) => step.id === (selected || chosen.at(-1)?.id))
  const previous = useRef<{ w: number; h: number; count: number; cols: number; current: number } | undefined>(
    undefined,
  )
  useEffect(() => {
    const query = matchMedia('(prefers-reduced-motion: reduce)')
    const changed = () => setReduce(query.matches)
    query.addEventListener('change', changed)
    return () => query.removeEventListener('change', changed)
  }, [])
  useEffect(() => {
    if (!w || !h) return
    const last = previous.current
    previous.current = { w, h, count, cols, current }
    const anchor = point(current >= 0 ? current + 1 : recording ? count - 1 : 0, cols)
    const viewport = graph.getViewport()
    const z = last ? viewport.zoom : Math.min(1, (w - 36) / width)
    const resized = !last || w !== last.w || h !== last.h || cols !== last.cols
    const boardHeight = (Math.ceil(count / cols) - 1) * spacingY + height
    const boardWidth = (cols - 1) * spacingX + width
    const centeredY = (h - boardHeight * z) / 2
    const x = resized ? (w - boardWidth * z) / 2 : viewport.x
    const fits = boardHeight * z < h - 134
    const y = resized || (last.count !== count && fits) ? Math.max(64, centeredY) : viewport.y
    const reveal = current >= 0 || recording
    const next = {
      x: reveal ? Math.max(20 - anchor.x * z, Math.min(x, w - 20 - (anchor.x + width) * z)) : x,
      y: reveal ? Math.max(64 - anchor.y * z, Math.min(y, h - 68 - (anchor.y + height) * z)) : y,
      zoom: z,
    }
    if (next.x !== viewport.x || next.y !== viewport.y || next.zoom !== viewport.zoom)
      void graph.setViewport(next, { duration: last ? duration : 0 })
  }, [w, h, cols, count, current, graph, duration, recording])
  useEffect(() => {
    if (layout) void graph.fitView({ padding: 0.2, minZoom: 0.04, maxZoom: 1.1, duration })
  }, [layout, graph, duration])
  const { nodes, edges } = useMemo(() => {
    const nodes: StepNode[] = []
    const edges: StepLink[] = []
    for (let i = 0; i < count; i++) {
      const step = steps[i - 1]
      const id = step ? 'step-' + step.id : i === 0 ? 'start' : 'end'
      const row = Math.floor(i / cols)
      const incoming =
        i === 0 ? undefined : i % cols === 0 ? Position.Top : row % 2 ? Position.Right : Position.Left
      const outgoing =
        i === count - 1
          ? undefined
          : (i + 1) % cols === 0
            ? Position.Bottom
            : row % 2
              ? Position.Left
              : Position.Right
      const title = step ? '步骤 ' + i + ' · ' + operationTitle(step) : !i ? '开始' : '结束'
      const tip = step
        ? title + ' · ' + (stepError(step) || caption(step)).slice(0, 150) + '，点击编辑，拖动排序'
        : title + '节点始终保留'
      nodes.push({
        type: 'recording',
        id,
        data: { index: i, step, incoming, outgoing },
        position: point(i, cols),
        width,
        height,
        // Keep measured handles when React Flow adopts a new controlled step list.
        measured: { width, height },
        deletable: false,
        draggable: !!step && !disabled && !active && chosen.length < 2,
        selectable: !!step,
        selected: !!step && marked.has(step.id),
        ariaLabel: title,
        domAttributes: { 'data-tip': tip } as HTMLAttributes<HTMLDivElement>,
      })
      if (i > 0) {
        const from = nodes[i - 1].id
        const edgeId = 'line-' + from
        edges.push({
          id: edgeId,
          type: 'sequence',
          source: from,
          target: id,
          selected: !chosen.length && edgeId === link,
          deletable: false,
          data: {
            index: i - 1,
            onAdd: (index, operation) => {
              choose([])
              add(index, operation)
            },
            disabled,
          },
          ariaLabel: '第 ' + i + ' 条连线，选择后插入操作',
          markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--graph-line)', width: 14, height: 14 },
        })
      }
    }
    return { nodes, edges }
  }, [steps, cols, count, chosen.length, marked, choose, active, link, add, disabled])
  const fit = () => void graph.fitView({ padding: 0.2, minZoom: 0.04, maxZoom: 1.1, duration })
  return (
    <div
      ref={host}
      className="graph-stage rec-stage"
      aria-label="录制流程图"
      onKeyDownCapture={(event) => {
        const target = event.target as Element
        if (target.closest('button,[role=menuitem],input,textarea,select')) return
        const edge = target.closest('.react-flow__edge')?.getAttribute('data-id')
        const node = target.closest('.react-flow__node')?.getAttribute('data-id')
        if ((edge || node) && ['Enter', ' '].includes(event.key)) {
          event.preventDefault()
          event.stopPropagation()
          if (edge) {
            choose([], edge)
          } else if (node) click(nodes.find((n) => n.id === node)?.data.step?.id, event.metaKey || event.ctrlKey)
          return
        }
        if (disabled || event.ctrlKey || event.metaKey) return
        if (event.key === '0') fit()
        if (event.key === '-') void graph.zoomOut({ duration })
        if (event.key === '+' || event.key === '=') void graph.zoomIn({ duration })
        if (selected && event.altKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
          event.preventDefault()
          event.stopPropagation()
          move(selected, event.key === 'ArrowUp' ? -1 : 1)
        }
      }}
    >
      <ReactFlow<StepNode, StepLink>
        nodes={drag ? nodes.map((n) => (n.id === drag.id ? { ...n, position: drag.position } : n)) : nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesConnectable={false}
        edgesReconnectable={false}
        deleteKeyCode={null}
        selectionKeyCode={canBatch ? 'Shift' : null}
        multiSelectionKeyCode={canBatch ? ['Meta', 'Control'] : null}
        data-multi={active}
        selectionMode={SelectionMode.Partial}
        selectionOnDrag={active}
        panOnDrag={!active}
        onSelectionStart={() => {
          window.getSelection()?.removeAllRanges()
          selecting.current = new Set()
        }}
        onNodesChange={(changes) => {
          if (!selecting.current) return
          for (const change of changes)
            if (change.type === 'select' && change.id.startsWith('step-')) {
              const id = change.id.slice(5)
              if (change.selected) selecting.current.add(id)
              else selecting.current.delete(id)
            }
          choose([...selecting.current])
        }}
        onSelectionEnd={() => {
          window.getSelection()?.removeAllRanges()
          selecting.current = null
        }}
        onNodeClick={(e, node) => click(node.data.step?.id, e.metaKey || e.ctrlKey)}
        onNodeContextMenu={(event, node) => {
          if (!event.ctrlKey) return
          event.preventDefault()
          click(node.data.step?.id, true)
        }}
        onNodeDrag={(_, node) => setDrag({ id: node.id, position: node.position })}
        onNodeDragStop={(_, node) => {
          setDrag(undefined)
          const { step, index } = node.data
          if (!step) return
          const next = Math.max(1, Math.min(steps.length, indexAt(node.position, cols)))
          if (next !== index) move(step.id, next - index)
          click(step.id)
        }}
        onPaneClick={() => click()}
        onEdgeClick={(_, edge) => {
          choose([], edge.id)
        }}
        onEdgeDoubleClick={(_, edge) => {
          choose([], edge.id)
        }}
        minZoom={0.04}
        maxZoom={2.5}
        zoomOnDoubleClick={false}
        onlyRenderVisibleElements={steps.length > 100}
        data-motion={motion && !reduce ? (count > 80 ? 'focused' : 'on') : 'off'}
      >
        <Background gap={24} size={1.25} color="var(--graph-dots)" />
        <Panel position="top-left" className="rec-append">
          {preview ? (
            <span className="rec-preview">AI 预览 · 尚未应用</span>
          ) : (
            <AddMenu index={steps.length} onAdd={add} disabled={disabled} />
          )}
          <span>{steps.length} 步</span>
          {canBatch && chosen.length > 0 && !selected && (
            <div className="graph-tools">
              <span className="canvas-chosen-count" role="status">
                已选 {chosen.length} 步
              </span>
              <ActionButton
                variant="ghost"
                size="icon-sm"
                label="复制所选步骤"
                tooltip="在选区后复制所选步骤（⌘/Ctrl D）"
                onClick={duplicate}
              >
                <Copy aria-hidden />
              </ActionButton>
              <ActionButton
                variant="ghost"
                size="icon-sm"
                label="删除所选步骤"
                tooltip="删除所选步骤（Delete），按 ⌘/Ctrl Z 撤销"
                onClick={erase}
              >
                <Trash2 aria-hidden />
              </ActionButton>
            </div>
          )}
        </Panel>
        <Panel position="bottom-left" className="graph-tools">
          <ActionButton
            size="icon-sm"
            variant="ghost"
            label="缩小"
            tooltip="缩小画布 (−)"
            disabled={zoom <= 0.04}
            onClick={() => void graph.zoomOut({ duration })}
          >
            <Minus aria-hidden />
          </ActionButton>
          <button
            data-tip="恢复 100% 缩放"
            aria-label="重置录制画布缩放"
            className="rec-zoom"
            onClick={() => void graph.zoomTo(1, { duration })}
          >
            {Math.round(zoom * 100)}%
          </button>
          <ActionButton
            size="icon-sm"
            variant="ghost"
            label="放大"
            tooltip="放大画布 (+)"
            disabled={zoom >= 2.5}
            onClick={() => void graph.zoomIn({ duration })}
          >
            <Plus aria-hidden />
          </ActionButton>
          <ActionButton size="icon-sm" variant="ghost" label="适应画布" tooltip="显示全部步骤 (0)" onClick={fit}>
            <Maximize aria-hidden />
          </ActionButton>
          {canBatch && (
            <CanvasActions
              sequential
              selectMode={active}
              toggleMode={toggle}
              selected={chosen.length}
              onArrange={(limit) => setLayout({ limit })}
            />
          )}
          <ActionButton
            size="icon-sm"
            variant="ghost"
            label="连线动效"
            tooltip={reduce ? '已跟随系统减少动态效果' : motion ? '关闭连线动效' : '开启连线动效'}
            aria-pressed={motion && !reduce}
            disabled={reduce}
            onClick={() => {
              localStorage.setItem('studio:flow-motion', motion ? 'off' : 'on')
              setMotion(!motion)
            }}
          >
            <Activity aria-hidden />
          </ActionButton>
        </Panel>
      </ReactFlow>
    </div>
  )
}

export function RecordingCanvas(props: Props) {
  return (
    <ReactFlowProvider>
      <Board {...props} />
    </ReactFlowProvider>
  )
}
