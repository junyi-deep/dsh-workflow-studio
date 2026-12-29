import {
  downstreamConflict,
  switchPorts,
  workflowDefinitionSchema,
  type WorkflowDefinition,
  type WorkflowEdge,
} from '@dsh-workflow/shared'
import type { Registry } from './registry.js'
import { validateBindings } from './bindings.js'
import { requiresBrowserLocator } from './catalog.js'
import { normalizeNodeType, type PortType, type ValidationIssue, type ValidationResult } from './types.js'

export function portsCompatible(source: string, target: string): boolean {
  // Trigger and JSON values are dynamic at design time. Concrete target ports
  // still enforce the actual value at runtime before node execution.
  return ['any', 'json', 'trigger'].includes(source) || ['any', 'json'].includes(target) || source === target
}

export function matchesPortType(value: unknown, type: string): boolean {
  if (['any', 'trigger', 'unknown'].includes(type)) return true
  if (type === 'array') return Array.isArray(value)
  if (type === 'object')
    return (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !ArrayBuffer.isView(value) &&
      !(value instanceof ArrayBuffer)
    )
  if (type === 'string') return typeof value === 'string'
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'binary') return value instanceof ArrayBuffer || ArrayBuffer.isView(value)
  if (type === 'json') {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
    if (typeof value === 'number') return Number.isFinite(value)
    if (Array.isArray(value)) return value.every((item) => matchesPortType(item, 'json'))
    if (
      value !== null &&
      typeof value === 'object' &&
      !ArrayBuffer.isView(value) &&
      !(value instanceof ArrayBuffer)
    ) {
      return Object.values(value).every((item) => matchesPortType(item, 'json'))
    }
    return false
  }
  return false
}

function isLoop(type: string): boolean {
  return ['loop', 'while', 'for'].includes(normalizeNodeType(type))
}
function isBackEdge(edge: WorkflowEdge, workflow: WorkflowDefinition): boolean {
  const target = workflow.nodes.find((node) => node.id === edge.target)
  return edge.targetHandle === 'next' && !!target && isLoop(target.type)
}

export function validateWorkflow(input: unknown, registry?: Registry): ValidationResult {
  const parsed = workflowDefinitionSchema.safeParse(input)
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map((issue) => ({
        code: 'SCHEMA',
        message: `${issue.path.join('.')}: ${issue.message}`,
      })),
      warnings: [],
    }
  }
  const workflow = parsed.data
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []
  validateBindings(workflow, errors)
  if (!workflow.name.trim()) errors.push({ code: 'EMPTY_NAME', message: '工作流名称不能为空' })
  if (!workflow.nodes.length) errors.push({ code: 'EMPTY_WORKFLOW', message: '请添加至少一个节点' })
  try {
    new Intl.DateTimeFormat('zh-CN', { timeZone: workflow.settings.timezone })
  } catch {
    errors.push({ code: 'INVALID_TIMEZONE', message: '请输入有效时区' })
  }
  const branchPorts = new Map<string, Set<string>>()
  const ids = new Set<string>()
  const edgeIds = new Set<string>()
  for (const node of workflow.nodes) {
    if (ids.has(node.id))
      errors.push({ code: 'DUPLICATE_NODE_ID', message: `Duplicate node ID "${node.id}"`, nodeId: node.id })
    ids.add(node.id)
    const kind = normalizeNodeType(node.type)
    const issue = (message: string, code = 'INVALID_NODE_CONFIG') =>
      errors.push({ nodeId: node.id, code, message: node.name + ' · ' + message })
    if (!node.name.trim()) issue('节点名称不能为空')
    const outgoing = workflow.edges.filter((edge) => edge.source === node.id)
    const conflict = downstreamConflict(node, outgoing)
    if (conflict)
      errors.push({
        code: 'MULTIPLE_DOWNSTREAM',
        nodeId: node.id,
        edgeId: conflict.edgeId,
        message: '「' + node.name + '」' + conflict.message,
      })
    if (kind === 'switch') {
      const branches = switchPorts(node.config.cases)
      branchPorts.set(node.id, new Set(['default', ...branches.names]))
      for (const message of branches.errors) issue(message)
    }
    if (node.onError === 'error-branch' && !outgoing.some((edge) => edge.sourceHandle === 'error'))
      issue('请连接错误处理分支', 'MISSING_ERROR_BRANCH')
    if (isLoop(kind)) {
      const body = outgoing.filter((edge) => edge.sourceHandle === 'loop').map((edge) => edge.target)
      const back = workflow.edges.filter((edge) => edge.target === node.id && edge.targetHandle === 'next')
      if (!body.length) issue('循环体未连接', 'EMPTY_LOOP_BODY')
      if (!back.length) issue('请将循环体连接回 next 端口', 'MISSING_LOOP_BACK_EDGE')
      const reachable = new Set(body)
      for (const source of reachable) {
        for (const edge of workflow.edges)
          if (edge.source === source && edge.targetHandle !== 'next') reachable.add(edge.target)
      }
      if (back.some((edge) => !reachable.has(edge.source)))
        issue('next 端口只能接收本循环体的返回值', 'INVALID_LOOP_BACK_EDGE')
    }
    if (registry && !registry.has(node.type)) {
      errors.push({
        code: 'UNKNOWN_NODE_TYPE',
        message:
          kind === 'retry'
            ? '旧版 Retry 节点没有重试效果。请删除它、连接上下游，并在需要重试的节点中设置重试次数。'
            : `未知节点类型 "${node.type}"`,
        nodeId: node.id,
      })
    } else if (registry) {
      const definition = registry.get(node.type).definition
      const schema = definition.configSchema as {
        required?: string[]
        properties?: Record<
          string,
          { title?: string; type?: string; minimum?: number; maximum?: number; enum?: unknown[] }
        >
      }
      for (const [field, rule] of Object.entries(schema.properties ?? {})) {
        const value = node.config[field]
        const label = rule.title ?? field
        if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
          if (schema.required?.includes(field)) issue('请填写' + label)
          continue
        }
        if (typeof value === 'string' && value.includes('{{')) continue
        if (rule.enum && !rule.enum.includes(field === 'method' ? String(value).toUpperCase() : value))
          issue(label + ' 的选项无效')
        if (rule.type === 'number' || rule.type === 'integer') {
          if (
            typeof value !== 'number' ||
            !Number.isFinite(value) ||
            (rule.type === 'integer' && !Number.isInteger(value)) ||
            value < (rule.minimum ?? -Infinity) ||
            value > (rule.maximum ?? Infinity)
          )
            issue(label + ' 超出允许范围')
        } else if (
          rule.type === 'array'
            ? !Array.isArray(value)
            : rule.type === 'object'
              ? !value || Array.isArray(value) || typeof value !== 'object'
              : rule.type && typeof value !== rule.type
        )
          issue(label + ' 的类型无效')
      }
      const config = node.config
      if (kind === 'http' && config.auth && config.auth !== 'auto' && !config.credentialId)
        issue('显式认证方式必须绑定凭据')
      if (
        kind === 'http' &&
        ['form', 'multipart'].includes(String(config.bodyType)) &&
        config.body !== undefined &&
        !(typeof config.body === 'string' && config.body.includes('{{')) &&
        (typeof config.body !== 'object' || !config.body || Array.isArray(config.body))
      )
        issue('表单需要对象格式的请求正文')
      if (
        (kind === 'http' || kind.startsWith('browser')) &&
        typeof config.url === 'string' &&
        config.url &&
        !config.url.includes('{{')
      ) {
        try {
          const url = new URL(config.url)
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
            issue('仅支持不含账号密码的 HTTP 或 HTTPS 地址')
        } catch {
          issue('无效的 URL')
        }
      }
      if (kind === 'csv' && typeof config.delimiter === 'string' && config.delimiter.length !== 1)
        issue('分隔符必须为一个字符')
      if (kind === 'knowledge-search' && !config.path && !Array.isArray(config.documents))
        issue('请提供文档或文件路径')
      if (kind === 'browser' && config.operation === 'navigate' && !config.url) issue('请填写目标 URL')
      if (kind === 'browser' && requiresBrowserLocator(config.operation) && !config.locator)
        issue('请填写元素定位器')
      if (kind === 'browser-upload-file' || (kind === 'browser' && config.operation === 'upload-file')) {
        // Match the adapter's precedence. A templated options object is resolved only at run time.
        if (!(typeof config.options === 'string' && config.options.includes('{{'))) {
          const options = config.options as Record<string, unknown> | undefined
          const paths = options?.files ?? options?.path ?? config.value
          const files = Array.isArray(paths) ? paths : [paths]
          if (!files.length || files.length > 20 || files.some((p) => typeof p !== 'string' || !p.trim()))
            issue('请提供 1 到 20 个非空文件路径')
        }
      }
      if (!definition.available)
        warnings.push({
          code: 'NODE_UNAVAILABLE',
          message: definition.unavailableReason ?? `Node "${node.type}" is unavailable`,
          nodeId: node.id,
        })
    }
  }
  for (const edge of workflow.edges) {
    if (edgeIds.has(edge.id))
      errors.push({ code: 'DUPLICATE_EDGE_ID', message: `Duplicate edge ID "${edge.id}"`, edgeId: edge.id })
    edgeIds.add(edge.id)
    const source = workflow.nodes.find((node) => node.id === edge.source)
    const target = workflow.nodes.find((node) => node.id === edge.target)
    if (!source || !target) {
      errors.push({
        code: 'DANGLING_EDGE',
        message: `Edge "${edge.id}" references a missing node`,
        edgeId: edge.id,
      })
      continue
    }
    if (source.id === target.id && !isBackEdge(edge, workflow))
      errors.push({
        code: 'SELF_LOOP',
        message: 'Only an explicit loop next edge may target the same node',
        edgeId: edge.id,
      })
    if (edge.targetHandle === 'next' && !isLoop(target.type))
      errors.push({
        code: 'INVALID_LOOP_BACK_EDGE',
        message: 'A next edge must target Loop, While, or For',
        edgeId: edge.id,
      })
    if (isBackEdge(edge, workflow) && source.id === target.id)
      errors.push({ code: 'EMPTY_LOOP_BODY', message: 'A loop requires at least one body node', edgeId: edge.id })
    const outputName = edge.sourceHandle ?? 'default'
    const errorPort = outputName === 'error' && source.onError === 'error-branch'
    const cases = branchPorts.get(source.id)
    if (cases && !cases.has(outputName) && !errorPort) {
      errors.push({
        code: 'UNKNOWN_SOURCE_PORT',
        nodeId: source.id,
        edgeId: edge.id,
        message: '「' + source.name + '」没有配置分支出口「' + outputName + '」',
      })
      continue
    }
    if (registry && registry.has(source.type) && registry.has(target.type)) {
      const sourceDefinition = registry.get(source.type).definition
      const targetDefinition = registry.get(target.type).definition
      const sourcePort =
        sourceDefinition.outputs.find((port) => port.name === (edge.sourceHandle ?? 'default')) ??
        (errorPort || cases ? { name: outputName, type: 'any' } : undefined)
      const targetPort = targetDefinition.inputs.find((port) => port.name === (edge.targetHandle ?? 'default'))
      if (!sourcePort)
        errors.push({
          code: 'UNKNOWN_SOURCE_PORT',
          message: `Unknown output port "${edge.sourceHandle ?? 'default'}" on ${source.id}`,
          edgeId: edge.id,
        })
      if (!targetPort)
        errors.push({
          code: 'UNKNOWN_TARGET_PORT',
          message: `Unknown input port "${edge.targetHandle ?? 'default'}" on ${target.id}`,
          edgeId: edge.id,
        })
      const loopMap =
        normalizeNodeType(source.type) === 'loop' &&
        edge.sourceHandle === 'loop' &&
        normalizeNodeType(target.type) === 'map'
      if (
        sourcePort &&
        targetPort &&
        !target.bindings?.inputs?.length &&
        !source.bindings?.outputs?.length &&
        !loopMap &&
        !portsCompatible(sourcePort.type as PortType, targetPort.type as PortType)
      ) {
        errors.push({
          code: 'PORT_TYPE_MISMATCH',
          message: `Cannot connect ${sourcePort.type} to ${targetPort.type}`,
          edgeId: edge.id,
        })
      }
    }
  }
  if (workflow.nodes.length > 1) {
    for (const node of workflow.nodes) {
      if (!workflow.edges.some((edge) => edge.source === node.id || edge.target === node.id)) {
        errors.push({
          code: 'ORPHAN_NODE',
          message: `「${node.name || node.id}」未连接，请连接前后节点或删除它`,
          nodeId: node.id,
        })
      }
    }
  }
  // Back edges belonging to explicit Loop/While/For constructs are excluded from DAG cycle detection.
  const adjacency = new Map<string, string[]>(workflow.nodes.map((node) => [node.id, []]))
  const indegree = new Map<string, number>(workflow.nodes.map((node) => [node.id, 0]))
  for (const edge of workflow.edges) {
    if (!ids.has(edge.source) || !ids.has(edge.target) || isBackEdge(edge, workflow)) continue
    adjacency.get(edge.source)!.push(edge.target)
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1)
  }
  const queue = workflow.nodes.filter((node) => indegree.get(node.id) === 0).map((node) => node.id)
  let visited = 0
  while (queue.length) {
    const id = queue.shift()!
    visited++
    for (const target of adjacency.get(id) ?? []) {
      const count = indegree.get(target)! - 1
      indegree.set(target, count)
      if (count === 0) queue.push(target)
    }
  }
  if (visited !== workflow.nodes.length)
    errors.push({ code: 'DAG_CYCLE', message: 'Workflow contains a cycle outside an explicit loop construct' })
  return { valid: errors.length === 0, errors, warnings }
}

export function assertValidWorkflow(input: unknown, registry?: Registry): WorkflowDefinition {
  const parsed = workflowDefinitionSchema.parse(input)
  const result = validateWorkflow(parsed, registry)
  if (!result.valid) {
    const error = new Error(
      `Workflow validation failed: ${result.errors.map((issue) => issue.message).join('; ')}`,
    )
    error.name = 'WorkflowValidationError'
    throw Object.assign(error, { code: 'INVALID_WORKFLOW', details: result.errors })
  }
  return parsed
}
