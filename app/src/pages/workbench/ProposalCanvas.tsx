import { useEffect, useId, useMemo } from 'react'
import { Background, ReactFlow, ReactFlowProvider, useReactFlow, useStore, type Edge } from '@xyflow/react'
import { Expand, Maximize, Minus, Plus, X } from 'lucide-react'
import { ActionButton } from '@/components/action-button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import type { WorkflowDefinition } from '@/lib/types'
import { autoArrange, cardSize, drawing, type GraphNode } from './graph'
import { graphEdgeTypes, graphNodeTypes } from './nodeTypes'
import './proposal-canvas.css'

type Props = { before?: WorkflowDefinition; after: WorkflowDefinition }

// Agent replies can reorder configuration keys without changing their values.
function canonical(value: unknown) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((key) => [key, v[key]]),
        )
      : v,
  )
}

function changes<T extends { id: string }>(before: T[] = [], after: T[]) {
  const remaining = new Map(before.map((item) => [item.id, item]))
  const added = new Set<string>()
  const modified = new Set<string>()
  for (const item of after) {
    const old = remaining.get(item.id)
    if (!old) added.add(item.id)
    else if (canonical(old) !== canonical(item)) modified.add(item.id)
    remaining.delete(item.id)
  }
  return {
    added: added.size,
    modified: modified.size,
    removed: remaining.size,
    className: (id: string) =>
      added.has(id) ? 'proposal-added' : modified.has(id) ? 'proposal-modified' : undefined,
  }
}

function overlaps(nodes: GraphNode[]) {
  const boxes = nodes
    .map(({ position, data }) => ({ ...position, ...cardSize(data.node) }))
    .sort((a, b) => a.x - b.x)
  return boxes.some((a, i) => {
    for (let j = i + 1; j < boxes.length && boxes[j].x < a.x + a.width; j++) {
      const b = boxes[j]
      if (a.y < b.y + b.height && b.y < a.y + a.height) return true
    }
    return false
  })
}

function preview({ before, after }: Props) {
  const nodes = changes(before?.nodes, after.nodes)
  const edges = changes(before?.edges, after.edges)
  const original = drawing(after)
  const rearranged = overlaps(original.nodes)
  const graph = rearranged ? autoArrange(original) : original
  return {
    rearranged,
    nodes: graph.nodes.map((node) => ({ ...node, className: nodes.className(node.id) })),
    edges: graph.edges.map((edge) => ({ ...edge, className: edges.className(edge.id) })),
    counts: [
      { name: '节点', ...nodes },
      { name: '连线', ...edges },
    ],
  }
}

const fitOptions = { padding: 0.2, maxZoom: 1.2 }

function Preview({ graph, expanded = false }: { graph: ReturnType<typeof preview>; expanded?: boolean }) {
  const id = useId()
  const { fitView, zoomIn, zoomOut } = useReactFlow<GraphNode, Edge>()
  const width = useStore((state) => state.width)
  const height = useStore((state) => state.height)
  const zoom = useStore((state) => state.transform[2])
  const empty = !graph.nodes.length
  const edges = useMemo(() => graph.edges.map((edge) => ({ ...edge, id: id + '-' + edge.id })), [graph.edges, id])

  useEffect(() => {
    if (width && height && !empty) void fitView(fitOptions)
  }, [width, height, empty, graph.nodes, fitView])

  return (
    <section className="graph-workspace proposal-canvas" aria-label="提案只读画布">
      <div className="proposal-toolbar">
        {expanded ? (
          <>
            <DialogTitle>提案预览</DialogTitle>
            <DialogDescription className="sr-only">只读画布，可拖动平移和缩放查看变更。</DialogDescription>
          </>
        ) : (
          <strong>提案预览</strong>
        )}
        {!empty && (
          <>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              label="缩小提案画布"
              tooltip="缩小预览"
              disabled={zoom <= 0.02}
              onClick={() => void zoomOut()}
            >
              <Minus aria-hidden />
            </ActionButton>
            <span className="proposal-zoom">{Math.round(zoom * 100)}%</span>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              label="放大提案画布"
              tooltip="放大预览"
              disabled={zoom >= 2.5}
              onClick={() => void zoomIn()}
            >
              <Plus aria-hidden />
            </ActionButton>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              label="适配提案画布"
              tooltip="显示提案中的全部节点"
              onClick={() => void fitView(fitOptions)}
            >
              <Maximize aria-hidden />
            </ActionButton>
          </>
        )}
        {expanded ? (
          <DialogClose asChild>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              label="关闭提案预览"
              tooltip="关闭大图，返回提案"
            >
              <X aria-hidden />
            </ActionButton>
          </DialogClose>
        ) : (
          <DialogTrigger asChild>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              label="展开提案预览"
              tooltip="在大窗口查看提案画布"
            >
              <Expand aria-hidden />
            </ActionButton>
          </DialogTrigger>
        )}
      </div>
      <div className="graph-stage proposal-stage">
        {empty ? (
          <span>提案中没有节点</span>
        ) : (
          <ReactFlow<GraphNode, Edge>
            id={id}
            nodes={graph.nodes}
            edges={edges}
            nodeTypes={graphNodeTypes}
            edgeTypes={graphEdgeTypes}
            nodesDraggable={false}
            nodesConnectable={false}
            edgesReconnectable={false}
            nodesFocusable={false}
            edgesFocusable={false}
            elementsSelectable={false}
            deleteKeyCode={null}
            selectionKeyCode={null}
            zoomOnScroll={expanded}
            preventScrolling={expanded}
            minZoom={0.02}
            maxZoom={2.5}
            fitView
            fitViewOptions={fitOptions}
            data-motion="off"
          >
            <Background gap={24} size={1.25} color="var(--graph-dots)" />
          </ReactFlow>
        )}
      </div>
      <div className="proposal-legend">
        {graph.rearranged && <span className="proposal-layout-hint">节点重叠，仅预览自动排版</span>}
        {graph.counts.map(({ name, added, modified, removed }) => (
          <div key={name}>
            <span>{name}</span>
            <span className="proposal-added">新增 {added}</span>
            <span className="proposal-modified">修改 {modified}</span>
            <span className={removed ? 'proposal-removed' : undefined}>删除 {removed}</span>
          </div>
        ))}
      </div>
    </section>
  )
}

export function ProposalCanvas({ before, after }: Props) {
  const graph = useMemo(() => preview({ before, after }), [before, after])
  // The assistant can be nested inside the designer's own ReactFlowProvider.
  return (
    <Dialog>
      <ReactFlowProvider>
        <Preview graph={graph} />
      </ReactFlowProvider>
      <DialogContent className="proposal-dialog" showCloseButton={false}>
        <ReactFlowProvider>
          <Preview graph={graph} expanded />
        </ReactFlowProvider>
      </DialogContent>
    </Dialog>
  )
}
