import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Background,
  BackgroundVariant,
  Handle,
  MiniMap,
  Panel,
  Position,
  useNodesInitialized,
  useReactFlow,
  useStore,
  useUpdateNodeInternals,
  type NodeProps,
} from '@xyflow/react'
import {
  AlignHorizontalDistributeCenter,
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
import { stateLabels } from '@/lib/format'
import { cardSize, ports, type GraphNode } from './graph'
import './workbench.css'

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

export function NodeIcon({ type, category }: { type: string; category?: string }) {
  const Icon = icons[type] ?? icons[category ?? ''] ?? CircleDot
  return (
    <span className="graph-icon" data-kind={category}>
      <Icon aria-hidden />
    </span>
  )
}

const portTitles: Record<string, string> = {
  true: '是',
  false: '否',
  loop: '循环',
  done: '完成',
  approved: '通过',
  rejected: '拒绝',
  error: '错误',
  default: '默认',
}

export function FlowCard({ data, selected, id }: NodeProps<GraphNode>) {
  const { node, category, record, inspect, invalid } = data
  const outputs = ports(node)
  const hasReturn = ['loop', 'while', 'for'].includes(node.type)
  const signature = outputs.join(',')
  const update = useUpdateNodeInternals()
  useEffect(() => {
    update(id)
  }, [id, signature, update])
  const state = record?.state
  const multiPort = outputs.length > 1 || hasReturn
  const description = node.type === 'http' ? String(node.config.method || 'GET') + ' · HTTP' : node.type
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
          style={hasReturn ? { top: '30%' } : undefined}
          isConnectable={!inspect}
        />
      )}
      {hasReturn && (
        <Handle
          id="next"
          type="target"
          position={Position.Left}
          aria-label="下一轮"
          style={{ top: '74%' }}
          isConnectable={!inspect}
        >
          <span className="port-title port-left">回边</span>
        </Handle>
      )}
      <NodeIcon category={category} type={node.type} />
      <div className={'min-w-0 flex-1 ' + (multiPort ? 'pr-7' : '')}>
        <div className="truncate text-[13px] font-semibold">{node.name || '未命名节点'}</div>
        <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
          {inspect ? <span className="graph-state">{stateLabels[state ?? 'PENDING']}</span> : description}
        </div>
      </div>
      {inspect && state === 'SUCCESS' && <CircleCheck className="graph-done" aria-hidden />}
      {outputs.map((output, index) => (
        <Handle
          key={output}
          id={output}
          aria-label={(portTitles[output] || output) + '输出'}
          type="source"
          position={Position.Right}
          isConnectable={!inspect}
          data-output={output}
          style={{ top: ((index + 0.5) / outputs.length) * 100 + '%' }}
        >
          {multiPort && <span className="port-title">{portTitles[output] || output}</span>}
        </Handle>
      ))}
    </div>
  )
}

type ToolsProps = {
  count: number
  onArrange?: () => void
  locked?: boolean
  toggleLock?: () => void
  fitToken?: number
  compact?: boolean
  children?: ReactNode
}

export function CanvasTools({ count, onArrange, locked, toggleLock, fitToken, compact, children }: ToolsProps) {
  const { fitView, zoomIn, zoomOut, getNodes, getNodesBounds, setCenter } = useReactFlow()
  const initialized = useNodesInitialized()
  const zoom = useStore((state) => Math.round(state.transform[2] * 100))
  const width = useStore((state) => state.width)
  const height = useStore((state) => state.height)
  const [showMap, setMap] = useState(true)
  const fit = useCallback(() => {
    void fitView({ padding: 0.18, minZoom: 0.14, maxZoom: 1.15, duration: 150 })
  }, [fitView])
  const fitted = useRef('')
  useEffect(() => {
    if (!initialized || !count || !width || !height) return
    const key = [width, height, fitToken, count].join('/')
    if (fitted.current === key) return
    const timer = setTimeout(() => {
      fitted.current = key
      const nodes = getNodes()
      const bounds = getNodesBounds(nodes)
      const focus = nodes.find((n) => n.selected) ?? nodes.find((n) => n.position.x === bounds.x)
      // Keep the active step readable on compact screens. The fit button still shows the full graph.
      if (focus && width < 540 && width / bounds.width < 0.86) {
        void setCenter(focus.position.x + 93, focus.position.y + 34, { zoom: 1, duration: 150 })
      } else fit()
    }, 75)
    return () => clearTimeout(timer)
  }, [initialized, width, height, fit, count, fitToken, getNodes, getNodesBounds, setCenter])
  return (
    <>
      <Background variant={BackgroundVariant.Dots} gap={18} size={1.15} color="var(--graph-dots)" />
      {count > 0 && showMap && !compact && width > 525 && height > 410 && (
        <MiniMap
          pannable
          zoomable
          nodeColor="var(--graph-line)"
          maskColor="var(--graph-mask)"
          style={{ width: 126, height: 78 }}
        />
      )}
      <Panel position="bottom-left" className="graph-tools">
        <ActionButton
          variant="ghost"
          size="icon-sm"
          label="缩小"
          tooltip="缩小画布"
          onClick={() => void zoomOut()}
        >
          <Minus aria-hidden />
        </ActionButton>
        <button
          className="min-w-10 rounded text-[11px] font-medium tabular-nums hover:bg-accent"
          aria-label="适配画布缩放"
          onClick={fit}
        >
          {zoom}%
        </button>
        <ActionButton variant="ghost" size="icon-sm" label="放大" tooltip="放大画布" onClick={() => void zoomIn()}>
          <Plus aria-hidden />
        </ActionButton>
        <ActionButton variant="ghost" size="icon-sm" label="适应画布" tooltip="显示全部节点" onClick={fit}>
          <Maximize aria-hidden />
        </ActionButton>
        {onArrange && (
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="自动布局"
            tooltip="按执行顺序排列节点"
            disabled={locked || !count}
            onClick={onArrange}
          >
            <AlignHorizontalDistributeCenter aria-hidden />
          </ActionButton>
        )}
        {!compact && width > 525 && height > 410 && (
          <ActionButton
            variant="ghost"
            size="icon-sm"
            label="小地图"
            tooltip={showMap ? '隐藏小地图' : '显示小地图'}
            aria-pressed={showMap}
            onClick={() => setMap(!showMap)}
          >
            <Map aria-hidden />
          </ActionButton>
        )}
        {toggleLock && !compact && (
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
