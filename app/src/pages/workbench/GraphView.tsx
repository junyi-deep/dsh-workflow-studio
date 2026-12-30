import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Background,
  BackgroundVariant,
  Handle,
  MiniMap,
  Panel,
  Position,
  useNodeConnections,
  useNodesInitialized,
  useReactFlow,
  useStore,
  useUpdateNodeInternals,
  type NodeProps,
  type Viewport,
} from '@xyflow/react'
import {
  ArrowRightLeft,
  Bot,
  Braces,
  CalendarClock,
  ChartNoAxesColumn,
  CheckCheck,
  CircleCheck,
  CircleDot,
  CircleStop,
  Clock,
  Code2,
  Database,
  FileInput,
  FileOutput,
  Filter,
  Activity,
  CircleAlert,
  GitBranch,
  GitFork,
  GitMerge,
  Globe,
  Hand,
  Hourglass,
  KeyRound,
  ListFilter,
  Lock,
  Map,
  Maximize,
  Minus,
  MousePointerClick,
  Network,
  PanelRight,
  Plus,
  Repeat,
  SquareMousePointer,
  TextCursorInput,
  Unlock,
  WandSparkles,
  Waypoints,
  Zap,
  type LucideIcon,
} from 'lucide-react'
import { ActionButton } from '@/components/action-button'
import { AgentIcon } from '@/components/context-help'
import { CanvasActions, type Arrange } from './CanvasActions'
import { formatDuration, stateLabels } from '@/lib/format'
import { cardSize, categories, names, occupiedOutput, ports, portTitles, type GraphNode } from './graph'
import './workbench.css'
import './canvas.css'
export { ConnectionPreview } from './FlowEdge'

const icons: Record<string, LucideIcon> = {
  trigger: Zap,
  logic: GitBranch,
  control: Waypoints,
  data: Braces,
  integration: Network,
  ai: WandSparkles,
  browser: Globe,
  code: Code2,
  'manual-trigger': MousePointerClick,
  'schedule-trigger': CalendarClock,
  'interval-trigger': Clock,
  'webhook-trigger': Network,
  'event-trigger': Zap,
  'file-trigger': FileInput,
  template: TextCursorInput,
  json: Braces,
  sqlite: Database,
  csv: ChartNoAxesColumn,
  filter: Filter,
  map: ListFilter,
  if: GitBranch,
  switch: GitFork,
  'data-transform': ArrowRightLeft,
  loop: Repeat,
  while: Repeat,
  for: Repeat,
  wait: Hand,
  delay: Hourglass,
  parallel: GitFork,
  merge: GitMerge,
  join: GitMerge,
  end: CircleStop,
  'human-approval': CheckCheck,
  'file-read': FileInput,
  'file-write': FileOutput,
  http: Globe,
  agent: Bot,
  'browser-click': SquareMousePointer,
  'browser-fill': KeyRound,
  'browser-type': TextCursorInput,
}

export function NodeIcon({
  type,
  category,
  config,
}: {
  type: string
  category?: string
  config?: Record<string, unknown>
}) {
  const Icon = icons[type] ?? icons[category ?? ''] ?? CircleDot
  const agent =
    config && ['agent', 'model', 'ai-decision'].includes(type)
      ? [config.agent, config.provider, config.model].filter((value) => typeof value === 'string').join(' ')
      : ''
  return (
    <span className="graph-icon" data-kind={category}>
      {agent ? <AgentIcon agent={agent} /> : <Icon aria-hidden />}
    </span>
  )
}

export const FlowCard = memo(function FlowCard({ data, selected, id, isConnectable }: NodeProps<GraphNode>) {
  const { node, category, record, inspect, invalid } = data
  const outgoing = useNodeConnections({ id, handleType: 'source' })
  const outputs = node.type === 'end' && !data.legacyEndOutput ? [] : ports(node)
  const hasReturn = ['loop', 'while', 'for'].includes(node.type)
  const signature = outputs.join(',')
  const update = useUpdateNodeInternals()
  useEffect(() => {
    update(id)
  }, [id, signature, update])
  const state = record?.state
  const multiPort = outputs.length > 1 || hasReturn
  const kind = names[node.type]
  const title =
    node.type === 'manual-trigger' && ['手动触发', 'Manual Trigger'].includes(node.name)
      ? '开始'
      : node.name || '未命名节点'
  const description =
    node.type === 'http'
      ? String(node.config.method || 'GET') + ' · HTTP'
      : (title !== kind && kind) || categories[category ?? ''] || node.type
  const connectable = isConnectable && !inspect
  return (
    <div
      className="graph-card"
      data-selected={selected}
      data-state={state}
      data-invalid={invalid}
      style={cardSize(node)}
    >
      {!node.type.endsWith('-trigger') && (
        <Handle
          id="default"
          type="target"
          position={Position.Left}
          aria-label="输入"
          data-tip={connectable ? '输入 · 连接上游节点' : undefined}
          style={hasReturn ? { top: '30%' } : undefined}
          isConnectable={connectable}
        />
      )}
      {hasReturn && (
        <Handle
          id="next"
          type="target"
          position={Position.Left}
          aria-label="下一轮"
          data-tip={connectable ? '回边 · 进入下一轮循环' : undefined}
          style={{ top: '74%' }}
          isConnectable={connectable}
        >
          <span className="port-title port-left">回边</span>
        </Handle>
      )}
      <NodeIcon category={category} type={node.type} config={node.config} />
      <div className={'min-w-0 flex-1 ' + (multiPort ? 'pr-7' : '')}>
        <div className="graph-card-title truncate" data-tip={title + ' · ' + node.type}>
          {title}
        </div>
        <div className="graph-card-caption truncate">
          {inspect || record ? (
            <>
              <span className="graph-state">{stateLabels[state ?? 'PENDING']}</span>
              {record?.durationMs != null && ' · ' + formatDuration(record.durationMs)}
            </>
          ) : (
            description
          )}
          {!inspect && description !== node.type && <span className="sr-only"> {node.type}</span>}
        </div>
      </div>
      {invalid && <CircleAlert className="graph-done" aria-label="配置异常" />}
      {state === 'SUCCESS' && <CircleCheck className="graph-done" aria-hidden />}
      {outputs.map((output, index) => (
        <Handle
          key={output}
          id={output}
          aria-label={(portTitles[output] || output) + '输出'}
          type="source"
          position={Position.Right}
          isConnectable={connectable && node.type !== 'end'}
          data-output={output}
          data-tip={
            connectable
              ? (portTitles[output] || output) +
                '输出 · ' +
                (occupiedOutput(node, output, outgoing) ? '已连接，选中连线可插入节点或断开' : '拖动连线')
              : undefined
          }
          style={{ top: ((index + 0.5) / outputs.length) * 100 + '%' }}
        >
          {multiPort && <span className="port-title">{portTitles[output] || output}</span>}
        </Handle>
      ))}
    </div>
  )
})

function miniMapColor(node: GraphNode) {
  return node.data.invalid || node.data.record?.state === 'FAILED'
    ? 'var(--yi-danger)'
    : node.selected || node.data.record?.state === 'RUNNING'
      ? 'var(--graph-accent)'
      : 'var(--graph-line)'
}

type ToolsProps = {
  count: number
  onArrange?: Arrange
  selectMode?: boolean
  toggleMode?: () => void
  selectedCount?: number
  locked?: boolean
  toggleLock?: () => void
  fitToken?: number
  compact?: boolean
  children?: ReactNode
}

export function CanvasTools({
  count,
  onArrange,
  selectMode,
  toggleMode,
  selectedCount,
  locked,
  toggleLock,
  fitToken,
  compact,
  children,
}: ToolsProps) {
  const { fitView, zoomIn, zoomOut, zoomTo, getNodes, getNodesBounds, getViewport, setViewport } =
    useReactFlow<GraphNode>()
  const initialized = useNodesInitialized()
  const zoom = useStore((state) => Math.round(state.transform[2] * 100))
  const width = useStore((state) => state.width)
  const height = useStore((state) => state.height)
  const canvas = useStore((state) => state.domNode)
  const [showMap, setMap] = useState(true)
  const [motion, setMotion] = useState(() => localStorage.getItem('studio:flow-motion') !== 'off')
  const [reduced, setReduced] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
  const duration = reduced ? 0 : 180
  const canMap = !compact && width > 515 && height > 360
  const fit = useCallback(() => {
    void fitView({ padding: 0.14, minZoom: 0.1, maxZoom: 1.15, duration })
  }, [fitView, duration])
  const fullSize = useCallback(() => void zoomTo(1, { duration }), [zoomTo, duration])

  useEffect(() => {
    const query = matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setReduced(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  useEffect(() => {
    if (!canvas) return
    canvas.setAttribute('data-motion', motion && !reduced ? (count > 80 ? 'focused' : 'on') : 'off')
    canvas.toggleAttribute('data-locked', Boolean(locked))
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable]'))
      )
        return
      // React Flow's box selection handles arrow keys separately from individual cards.
      if (
        locked &&
        event.key.startsWith('Arrow') &&
        event.target instanceof Element &&
        event.target.closest('.react-flow__node, .react-flow__nodesselection-rect')
      ) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return
      if (event.key === '+' || event.key === '=') void zoomIn({ duration })
      else if (event.key === '-') void zoomOut({ duration })
      else if (event.key === '0') fit()
      else if (event.key === '1') fullSize()
      else return
      event.preventDefault()
    }
    canvas.addEventListener('keydown', shortcut, true)
    return () => {
      canvas.removeEventListener('keydown', shortcut, true)
      canvas.removeAttribute('data-motion')
      canvas.removeAttribute('data-locked')
    }
  }, [canvas, motion, reduced, count, duration, fit, fullSize, zoomIn, zoomOut, locked])

  const previous = useRef<{ width: number; height: number; fitToken?: number; auto?: Viewport } | null>(null)
  useEffect(() => {
    if (!count) previous.current = null
    if (!initialized || !count || !width || !height) return
    // Wait for panels to finish resizing. Preserve manual pan/zoom during edits.
    const timer = setTimeout(() => {
      const last = previous.current
      const nodes = getNodes()
      const selected = nodes.find((n) => n.selected)
      const bounds = getNodesBounds(nodes)
      const current = getViewport()
      // Refit an automatically framed graph when a panel resizes it. During
      // edits only follow short flows, and always respect a manual pan or zoom.
      const resized = !!last && (last.width !== width || last.height !== height)
      const auto = last?.auto
      const following =
        (resized || count <= 3) &&
        auto &&
        Math.abs(auto.x - current.x) < 1 &&
        Math.abs(auto.y - current.y) < 1 &&
        Math.abs(auto.zoom - current.zoom) < 0.001
      const arrange = !last || last.fitToken !== fitToken || following
      const available = Math.min((width - 96) / bounds.width, (height - 138) / bounds.height)
      const minimum = count <= 3 ? 0.32 : count <= 6 ? 0.56 : 0.8
      const floor =
        last && last.fitToken !== fitToken ? 0.1 : following ? Math.min(minimum, current.zoom) : minimum
      const scale = arrange ? Math.min(1.12, Math.max(floor, available)) : current.zoom
      let x = arrange
        ? (width - bounds.width * scale) / 2 - bounds.x * scale
        : current.x + (width - last.width) / 2
      let y = arrange
        ? (height - bounds.height * scale) / 2 - bounds.y * scale
        : current.y + (height - last.height) / 2
      const focus = selected ?? (arrange ? nodes.find((n) => n.position.x === bounds.x) : undefined)
      if (focus) {
        // Keep the focused node fully on screen even when the complete flow is too wide to read.
        const size = cardSize(focus.data.node)
        const left = focus.position.x * scale
        const top = focus.position.y * scale
        x = Math.max(42 - left, Math.min(x, width - 42 - left - size.width * scale))
        y = Math.max(34 - top, Math.min(y, height - 76 - top - size.height * scale))
      }
      const viewport = { x, y, zoom: scale }
      previous.current = { width, height, fitToken, auto: arrange ? viewport : undefined }
      // A second resize must never mix the last target dimensions with an
      // intermediate camera position from a still running transition.
      if (x !== current.x || y !== current.y || scale !== current.zoom)
        void setViewport(viewport, { duration: last && !resized ? duration : 0 })
    }, 55)
    return () => clearTimeout(timer)
  }, [initialized, width, height, count, fitToken, getNodes, getNodesBounds, getViewport, setViewport, duration])
  return (
    <>
      <Background variant={BackgroundVariant.Dots} gap={24} size={1.25} color="var(--graph-dots)" />
      {count > 0 && showMap && canMap && (
        <MiniMap
          pannable
          zoomable
          ariaLabel="工作流小地图"
          nodeColor={miniMapColor}
          nodeBorderRadius={10}
          maskStrokeColor="var(--graph-accent)"
          maskStrokeWidth={1.4}
          maskColor="var(--graph-mask)"
          style={{ width: 142, height: 90 }}
        />
      )}
      <Panel position="bottom-left" className="graph-tools">
        <ActionButton
          variant="ghost"
          size="icon-sm"
          label="缩小"
          tooltip="缩小画布 (−)"
          disabled={zoom <= 10}
          onClick={() => void zoomOut({ duration })}
        >
          <Minus aria-hidden />
        </ActionButton>
        <button
          className="min-w-10 rounded text-[11px] font-medium tabular-nums hover:bg-accent"
          aria-label="适配画布缩放"
          data-tip="恢复 100% 缩放 (1)"
          onClick={fullSize}
        >
          {zoom}%
        </button>
        <ActionButton
          variant="ghost"
          size="icon-sm"
          label="放大"
          tooltip="放大画布 (+)"
          disabled={zoom >= 250}
          onClick={() => void zoomIn({ duration })}
        >
          <Plus aria-hidden />
        </ActionButton>
        <ActionButton
          variant="ghost"
          size="icon-sm"
          label="适应画布"
          tooltip="显示全部节点 (0)"
          disabled={!count}
          onClick={fit}
        >
          <Maximize aria-hidden />
        </ActionButton>
        {onArrange && toggleMode && (
          <CanvasActions
            selected={selectedCount ?? 0}
            selectMode={!!selectMode}
            toggleMode={toggleMode}
            disabled={locked || !count}
            onArrange={onArrange}
          />
        )}
        {!reduced && (
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="连线流光"
            tooltip={motion ? '暂停连线流光' : '开启连线流光'}
            aria-pressed={motion}
            onClick={() => {
              localStorage.setItem('studio:flow-motion', motion ? 'off' : 'on')
              setMotion(!motion)
            }}
          >
            <Activity aria-hidden />
          </ActionButton>
        )}
        {canMap && (
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="小地图"
            tooltip={showMap ? '隐藏小地图（可拖动平移、滚轮缩放）' : '显示小地图'}
            aria-pressed={showMap}
            onClick={() => setMap(!showMap)}
          >
            <Map aria-hidden />
          </ActionButton>
        )}
        {toggleLock && (
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="画布锁定"
            tooltip={locked ? '允许移动与连线' : '锁定节点位置和连线'}
            aria-pressed={locked}
            onClick={toggleLock}
          >
            {locked ? <Lock aria-hidden /> : <Unlock aria-hidden />}
          </ActionButton>
        )}
      </Panel>
      {children}
    </>
  )
}

export function PropertiesToggle({ active, toggle }: { active: boolean; toggle: () => void }) {
  return (
    <ActionButton
      variant="ghost"
      size="icon-sm"
      label="配置面板"
      tooltip={active ? '收起配置面板' : '打开配置面板'}
      aria-pressed={active}
      onClick={toggle}
    >
      <PanelRight aria-hidden />
    </ActionButton>
  )
}
