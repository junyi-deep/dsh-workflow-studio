import { memo } from 'react'
import { Plus } from 'lucide-react'
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  getSmoothStepPath,
  Position,
  useStore,
  type ConnectionLineComponentProps,
  type Edge,
  type EdgeProps,
  type XYPosition,
} from '@xyflow/react'
import type { GraphNode } from './graph'

// A backwards link on the same row must go around both cards. The usual
// midpoint-based route runs straight through their contents in this case.
function route(sourceX: number, sourceY: number, targetX: number, targetY: number, bottom?: number) {
  const points = {
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
  }
  if (targetX > sourceX + 8) return getBezierPath(points)
  if (bottom === undefined) return getSmoothStepPath({ ...points, borderRadius: 22, offset: 28 })
  const y = bottom + 36
  const x = (sourceX + targetX) / 2
  const path = `M${sourceX},${sourceY} q30,0 30,26 V${y - 26} q0,26 -30,26 H${targetX} q-30,0 -30,-26 V${targetY + 26} q0,-26 30,-26`
  return [path, x, y] as const
}

type Insert = (screen: XYPosition) => void

function EdgeInsert({ x, y, insert }: XYPosition & { insert: Insert }) {
  const zoom = useStore((s) => s.transform[2])
  return (
    <EdgeLabelRenderer>
      <button
        type="button"
        className="flow-insert nodrag nopan"
        aria-label="在连线中插入节点"
        aria-haspopup="dialog"
        data-tip="选择节点插入连线，保留原有条件"
        style={{
          position: 'absolute',
          transform: `translate(-50%, -50%) translate(${x}px, ${y}px) scale(${1 / zoom})`,
        }}
        onDoubleClick={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          const rect = event.currentTarget.getBoundingClientRect()
          insert({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 })
        }}
      >
        <Plus size={16} strokeWidth={2.5} aria-hidden />
      </button>
    </EdgeLabelRenderer>
  )
}

export const FlowEdge = memo(function FlowEdge(props: EdgeProps<Edge<{ insert?: Insert }>>) {
  const { id, source, target, sourceX, sourceY, targetX, targetY, label, animated, style, markerEnd } = props
  const related = useStore((s) => s.nodeLookup.get(source)?.selected || s.nodeLookup.get(target)?.selected)
  const bottom = useStore((s) => {
    if (sourceX < targetX || Math.abs(sourceY - targetY) > 108) return
    const from = s.nodeLookup.get(source)
    const to = s.nodeLookup.get(target)
    if (!from || !to) return
    return Math.max(
      from.internals.positionAbsolute.y + (from.measured.height ?? 68),
      to.internals.positionAbsolute.y + (to.measured.height ?? 68),
    )
  })
  const [path, x, y] = route(sourceX, sourceY, targetX, targetY, bottom)
  const insert = props.selected && props.data?.insert
  const limit = Math.min(24, Math.max(3, Math.floor(Math.abs(targetX - sourceX) / 11) - 2))
  const display = typeof label === 'string' && label.length > limit ? label.slice(0, limit - 1) + '…' : label
  return (
    <g
      className="flow-link"
      data-related={related}
      data-port={props.sourceHandleId}
      data-inactive={Boolean(style?.strokeDasharray)}
    >
      <path d={path} className="flow-glow" />
      <BaseEdge
        id={id}
        path={path}
        style={style}
        markerEnd={markerEnd}
        interactionWidth={22}
        labelX={x}
        labelY={insert ? y - 36 : y}
        label={display}
        labelBgPadding={[5, 3]}
        labelBgBorderRadius={5}
      />
      {insert && <EdgeInsert x={x} y={y} insert={insert} />}
      {!style?.strokeDasharray && (!style?.stroke || animated) && (
        <>
          <path className="flow-pulse flow-trail" d={path} pathLength={100} />
          <path className="flow-pulse" d={path} pathLength={100} />
        </>
      )}
    </g>
  )
})

export function ConnectionPreview({
  fromX,
  fromY,
  toX,
  toY,
  fromHandle,
  connectionStatus,
}: ConnectionLineComponentProps<GraphNode>) {
  const [path] = fromHandle.type === 'source' ? route(fromX, fromY, toX, toY) : route(toX, toY, fromX, fromY)
  return (
    <g className="flow-preview" data-status={connectionStatus}>
      <path className="flow-glow" d={path} />
      <path className="react-flow__connection-path" d={path} />
      <circle cx={toX} cy={toY} r={4} />
    </g>
  )
}
