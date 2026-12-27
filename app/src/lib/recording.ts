import type { WorkflowDefinition, WorkflowNode } from './types'

export const locatorKinds = ['getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'locator'] as const
export type Locator = { kind: (typeof locatorKinds)[number]; value: string; options?: Record<string, unknown> }
export type RecorderStep = {
  id: string
  operation: string
  timestamp: string
  url?: string
  locator?: Locator
  value?: unknown
  sensitive?: boolean
  network?: { method: string; url: string; status?: number; resourceType?: string }
}
export type Recording = {
  version: '1.0'
  name: string
  startedAt: string
  finishedAt?: string
  initialUrl?: string
  steps: RecorderStep[]
}
export type Command = {
  operation: string
  url?: string
  value?: unknown
  locator?: Locator
  options?: { recorderStepId?: string; replaySensitive?: boolean }
}
export type Generated = { recording: Recording; steps: RecorderStep[]; commands: Command[]; script: string }

export function needsSecret(step: RecorderStep) {
  return (
    ['fill', 'type'].includes(step.operation) &&
    (step.sensitive ||
      step.value === '[REDACTED]' ||
      /password|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key/i.test(
        step.locator?.value ?? '',
      ))
  )
}

export function protectStep(step: RecorderStep) {
  if (needsSecret(step)) return { ...step, sensitive: true, value: '[REDACTED]' }
  return step
}

// The recorder can coalesce recent keystrokes into one new step. Retain edited
// rows and their order, drop superseded server rows and never resurrect deletions.
export type StepList = { steps: RecorderStep[]; seen: Set<string>; edited: Set<string> }
export const emptyList = (): StepList => ({ steps: [], seen: new Set(), edited: new Set() })
export function reconcile(current: StepList, remote: RecorderStep[]): StepList {
  const ids = new Set(remote.map((step) => step.id))
  const kept = current.steps.filter((step) => current.edited.has(step.id) || ids.has(step.id))
  const additions = remote.filter((step) => !current.seen.has(step.id)).map(protectStep)
  if (!additions.length && kept.length === current.steps.length) return current
  return { ...current, steps: [...kept, ...additions], seen: new Set([...current.seen, ...ids]) }
}

export function positions(source: WorkflowDefinition) {
  const label = (id: string) => source.nodes.find((n) => n.id === id)?.name ?? id
  const links = source.edges.map((edge) => ({
    key: 'edge:' + edge.id,
    title:
      label(edge.source) +
      (edge.sourceHandle ? ' [' + edge.sourceHandle + ']' : '') +
      ' → ' +
      label(edge.target) +
      (edge.targetHandle ? ' [' + edge.targetHandle + ']' : ''),
    detail: edge.condition,
    terminal: source.nodes.some((n) => n.id === edge.target && n.type === 'end'),
  }))
  const tails = source.nodes
    .filter((n) => n.type !== 'end' && !source.edges.some((e) => e.source === n.id))
    .map((n) => ({
      key: 'tail:' + n.id,
      title: n.name + ' 之后',
      detail: undefined,
      terminal: false,
    }))
  return source.nodes.length
    ? [...links, ...tails].sort((a, b) => Number(b.terminal) - Number(a.terminal))
    : [{ key: 'empty', title: '创建手动触发入口和结束节点', detail: undefined, terminal: true }]
}

const newId = (prefix: string) => prefix + '_' + crypto.randomUUID().replaceAll('-', '').slice(0, 14)
export function insertCommands(
  source: WorkflowDefinition,
  commands: Command[],
  position = positions(source)[0]?.key,
): WorkflowDefinition {
  if (!commands.length || !position) throw new Error('请选择插入位置并保留至少一个步骤')
  const result = structuredClone(source)
  const defaults = {
    timeoutMs: 30000,
    retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' },
    onError: 'fail',
  } as const
  if (!result.nodes.length) {
    const entry = newId('manual'),
      end = newId('end')
    result.nodes.push(
      {
        id: entry,
        type: 'manual-trigger',
        name: '手动触发',
        position: { x: 0, y: 120 },
        config: {},
        risk: 'low',
        ...defaults,
      },
      { id: end, type: 'end', name: '结束', position: { x: 280, y: 120 }, config: {}, risk: 'low', ...defaults },
    )
    result.edges.push({ id: newId('edge'), source: entry, target: end })
    position = 'edge:' + result.edges[0].id
  }
  const edge = result.edges.find((e) => 'edge:' + e.id === position)
  const sourceNode = result.nodes.find((n) => (edge ? n.id === edge.source : 'tail:' + n.id === position))
  if (!sourceNode) throw new Error('插入位置已失效，请重新选择工作流')
  const target = result.nodes.find((n) => n.id === edge?.target)
  const y = target?.position.y ?? sourceNode.position.y
  const sessionId = newId('recording')
  const added: WorkflowNode[] = commands.map((command, i) => ({
    id: newId('browser'),
    type: 'browser-' + command.operation,
    name: 'Browser ' + command.operation + ' ' + (i + 1),
    position: { x: sourceNode.position.x + 280 * (i + 1), y },
    config: { ...command, sessionId },
    risk: 'high',
    ...defaults,
  }))
  if (edge && target) {
    if (edge.targetHandle !== 'next') {
      const after = new Set([target.id])
      for (const id of after)
        for (const link of result.edges)
          if (link.source === id && link.targetHandle !== 'next') after.add(link.target)
      for (const n of result.nodes) if (after.has(n.id)) n.position.x += 280 * added.length
    }
    // Preserve the original conditional branch and evaluate it on its original
    // source. A target handle (especially loop.next) belongs on the final edge.
    const { targetHandle } = edge
    edge.target = added[0].id
    delete edge.targetHandle
    result.edges.push({
      id: newId('edge'),
      source: added.at(-1)!.id,
      target: target.id,
      ...(targetHandle ? { targetHandle } : {}),
    })
  } else {
    result.edges.push({ id: newId('edge'), source: sourceNode.id, target: added[0].id })
  }
  for (let i = 1; i < added.length; i++)
    result.edges.push({ id: newId('edge'), source: added[i - 1].id, target: added[i].id })
  result.nodes.push(...added)
  return result
}
