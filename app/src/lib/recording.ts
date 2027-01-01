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
  afterAction?: boolean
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
  options?: { recorderStepId?: string; replaySensitive?: boolean; afterAction?: boolean }
}
export type Generated = { recording: Recording; steps: RecorderStep[]; commands: Command[]; script: string }

export type BrowserScript = {
  id: string
  version: number
  name: string
  createdAt: string
  updatedAt: string
  recording: Recording
  commands: Command[]
}
export type ScriptSummary = Pick<BrowserScript, 'id' | 'version' | 'name'>
export type ScriptBindings = Record<string, { credentialId: string; credentialField: string }>

export const actions = {
  navigate: '打开网页',
  click: '点击',
  'double-click': '双击',
  fill: '填写输入框',
  type: '逐字输入',
  select: '选择选项',
  check: '勾选状态',
  wait: '等待',
  scroll: '滚动页面',
  screenshot: '页面截图',
  'extract-text': '提取文本',
  'extract-elements': '提取元素',
} as const
export type Operation = keyof typeof actions
export function operationTitle(step: RecorderStep) {
  if (step.operation === 'navigate' && step.afterAction) return '等待页面跳转'
  return actions[step.operation as Operation] ?? step.operation
}
export function makeStep(operation: Operation, old?: RecorderStep): RecorderStep {
  const next: RecorderStep = {
    id: old?.id ?? newId('step'),
    timestamp: old?.timestamp ?? new Date().toISOString(),
    operation,
  }
  switch (operation) {
    case 'navigate':
      return { ...next, url: old?.url ?? '' }
    case 'wait':
      return { ...next, value: 1000 }
    case 'scroll':
      return { ...next, value: 640 }
    case 'screenshot':
      return next
    default: {
      const locator = old?.locator ?? {
        kind: 'locator',
        value: operation === 'extract-text' ? 'body' : '',
      }
      const value = operation === 'check' ? true : ['fill', 'type', 'select'].includes(operation) ? '' : undefined
      return protectStep({ ...next, locator, value })
    }
  }
}
export function validAddress(url: string) {
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return false
  const parsed = new URL(url)
  return !parsed.username && !parsed.password
}
export function stepError(step: RecorderStep) {
  if (step.operation === 'navigate' && !validAddress(step.url ?? ''))
    return '请填写不含账号密码的 HTTP 或 HTTPS 地址。'
  if (step.locator && !step.locator.value.trim()) return '请填写元素定位值。'
  if (
    ['wait', 'scroll'].includes(step.operation) &&
    !step.locator &&
    (step.value === '' || !Number.isFinite(Number(step.value)))
  )
    return '请填写数值。'
  if (step.operation === 'wait' && !step.locator && (Number(step.value) < 0 || Number(step.value) > 30000))
    return '等待时间应在 0 到 30,000 毫秒之间。'
}

export function needsSecret(step: RecorderStep) {
  return (
    ['fill', 'type'].includes(step.operation) &&
    (step.sensitive ||
      step.value === '[REDACTED]' ||
      /pass(word)?|secret|token|api[-_\s]?key|authorization|cookie|credential|private[-_\s]?key|one[-_\s]?time[-_\s]?code|密码|口令|密钥|验证码|令牌/i.test(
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
export function insertScript(
  source: WorkflowDefinition,
  script: BrowserScript,
  bindings: ScriptBindings,
  position = positions(source)[0]?.key,
): WorkflowDefinition {
  if (!script.commands.length || !position) throw new Error('请选择插入位置并保留至少一个步骤')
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
        name: '开始',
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
  const added: WorkflowNode = {
    id: newId('browser'),
    type: 'browser-script',
    name: script.name,
    position: { x: sourceNode.position.x + 280, y },
    config: {
      scriptId: script.id,
      scriptVersion: script.version,
      ...(Object.keys(bindings).length ? { bindings } : {}),
    },
    risk: 'high',
    ...defaults,
    timeoutMs: 120000,
  }
  if (edge && target) {
    if (edge.targetHandle !== 'next') {
      const after = new Set([target.id])
      for (const id of after)
        for (const link of result.edges)
          if (link.source === id && link.targetHandle !== 'next') after.add(link.target)
      for (const n of result.nodes) if (after.has(n.id)) n.position.x += 280
    }
    // Preserve the original conditional branch and evaluate it on its original
    // source. A target handle (especially loop.next) belongs on the final edge.
    const { targetHandle } = edge
    edge.target = added.id
    delete edge.targetHandle
    result.edges.push({
      id: newId('edge'),
      source: added.id,
      target: target.id,
      ...(targetHandle ? { targetHandle } : {}),
    })
  } else {
    result.edges.push({ id: newId('edge'), source: sourceNode.id, target: added.id })
  }
  result.nodes.push(added)
  return result
}
