import {
  type WorkflowDefinition,
  type WorkflowNode,
  type DataField,
  parseFieldValue,
  checkFieldValue,
  upstreamIds,
  safeName,
  hasPrivateLiteral,
} from '@dsh-workflow/shared'
import { expressionPaths, renderTemplate } from './expression.js'
import { normalizeNodeType, type ValidationIssue } from './types.js'
import { WorkflowError } from './errors.js'

type Values = Record<string, unknown>
const isRecord = (v: unknown): v is Values => !!v && typeof v === 'object' && !Array.isArray(v)
const get = (obj: unknown, key: string) => (isRecord(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined)
const dynamic = (s: string) => s.includes('{{')
const failure = (message: string): never => {
  throw new WorkflowError(message, 'INVALID_FIELD')
}
const location = (name: string, field: DataField) => name + '.' + field.name
function literal(text: string, field: DataField, path: string) {
  try {
    return parseFieldValue(text, field.type)
  } catch {
    return failure('「' + path + '」请填写有效的 JSON 值')
  }
}

// $env is reserved only in workflows that opt into declaring session variables.
// $input allows a non-object payload and overrides to travel together through all launch APIs.
export function initialValues(def: WorkflowDefinition, payload: unknown) {
  const fields = def.settings.variables ?? []
  const env: Values = {}
  let input = payload
  if (!fields.length) return { input, env }
  const overrides = get(payload, '$env')
  if (overrides !== undefined) {
    if (!isRecord(overrides)) return failure('运行输入中的 $env 必须是对象')
    for (const key of Object.keys(overrides))
      if (!fields.some((f) => f.name === key)) failure('未定义环境变量「' + key + '」')
    const data = { ...(payload as Values) }
    delete data.$env
    input = Object.keys(data).length === 1 && Object.hasOwn(data, '$input') ? data.$input : data
  }
  for (const field of fields) {
    const path = 'env.' + field.name
    const value =
      isRecord(overrides) && Object.hasOwn(overrides, field.name)
        ? overrides[field.name]
        : literal(field.value ?? '', field, path)
    checkFieldValue(field, value, path)
    if (value !== undefined) env[field.name] = value
  }
  return { input, env }
}

export function mappedValue(
  fields: DataField[] | undefined,
  source: unknown,
  scope: Values,
  origin: string,
): unknown {
  if (!fields?.length) return source
  const mapped: Values = {}
  for (const field of fields) {
    const path = field.name === '$' ? origin : location(origin, field)
    const text = field.value
    let value: unknown
    if (text) value = dynamic(text) ? renderTemplate(text, scope) : literal(text, field, path)
    else value = field.name === '$' ? source : get(source, field.name)
    if (field.type === 'object' && field.fields?.length) {
      if (value != null && !isRecord(value)) failure('「' + path + '」应为对象')
      value = mappedValue(field.fields, value, scope, path)
    }
    checkFieldValue(field, value, path)
    if (field.name === '$') return value ?? null
    if (value !== undefined) mapped[field.name] = value
  }
  return mapped
}

// Committed node outputs are the journal. Recovery and retry see only writes
// of completed, retained nodes, never failed attempts or skipped branches.
export function updatedEnvironment(def: WorkflowDefinition, env: Values, node: WorkflowNode, output: unknown) {
  const writes: Values = {}
  function collect(fields: DataField[], data: unknown) {
    for (const field of fields) {
      const value = field.name === '$' ? data : get(data, field.name)
      if (field.assign && value !== undefined) writes[field.assign] = value
      if (field.fields) collect(field.fields, value)
    }
  }
  if (!node.bindings?.outputs?.length) return env
  collect(node.bindings.outputs, output)
  const next = { ...env }
  for (const [name, value] of Object.entries(writes)) {
    const field = def.settings.variables?.find((item) => item.name === name)
    if (!field) return failure('未定义环境变量「' + name + '」')
    checkFieldValue(field, value, 'env.' + name)
    next[name] = value
  }
  return next
}

const reserved = new Set([
  'input',
  '$input',
  '$json',
  'iteration',
  'nodes',
  'env',
  'output',
  'item',
  'index',
  'value',
  'subworkflow',
  'source',
  'run',
])
function pathsIn(value: unknown, visit: (source: string) => void) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/\{\{([\s\S]*?)\}\}/g)) visit(match[1])
  } else if (value && typeof value === 'object') for (const child of Object.values(value)) pathsIn(child, visit)
}

function nodeExpressions(node: WorkflowNode, visit: (source: string) => void) {
  const kind = normalizeNodeType(node.type)
  for (const [key, value] of Object.entries(node.config)) {
    if (key === 'code' && kind.startsWith('code-')) continue
    pathsIn(value, visit)
    if (
      typeof value === 'string' &&
      (['condition', 'expression'].includes(key) || (kind === 'switch' && key === 'value')) &&
      !dynamic(value)
    )
      visit(value)
  }
  for (const op of [node.config.operations, node.config.cases])
    if (Array.isArray(op))
      for (const step of op) {
        if (typeof step?.expression === 'string') visit(step.expression)
        if (typeof step?.when === 'string') visit(step.when)
      }
}

function fieldCheck(
  fields: DataField[] | undefined,
  role: 'inputs' | 'outputs' | 'variables',
  variables: DataField[],
  visit: (s: string) => void,
  seen = new Set<string>(),
  depth = 0,
) {
  if (!fields?.length) return
  if (depth > 8) failure('字段嵌套最多 8 层')
  const names = new Set<string>()
  for (const field of fields) {
    const key = field.name
    if (key === '$' && (role === 'variables' || fields.length !== 1 || depth))
      failure('整值 $ 只能作为唯一的顶层输入或输出')
    if (key !== '$' && !safeName(key)) failure('请填写有效字段名，以字母、中文或下划线开头，子字段请在对象内添加')
    if (names.has(key)) failure('字段「' + key + '」重复')
    names.add(key)
    if (field.assign) {
      if (role !== 'outputs') failure('只有输出字段可以写入环境变量')
      const dest = variables.find((v) => v.name === field.assign)
      if (!dest) failure('环境变量「' + field.assign + '」不存在')
      if (seen.has(field.assign)) failure('同一节点不能重复写入「' + field.assign + '」')
      if (
        dest &&
        field.type !== 'any' &&
        dest.type !== 'any' &&
        field.type !== dest.type &&
        !(['record', 'object'].includes(dest.type) && ['record', 'object'].includes(field.type))
      )
        failure('字段「' + key + '」与环境变量「' + field.assign + '」类型不兼容')
      seen.add(field.assign)
    }
    if (field.value) {
      if (hasPrivateLiteral(key, field.value)) failure('敏感字段「' + key + '」不能保存明文值，请使用凭据')
      if (role !== 'variables' && dynamic(field.value)) {
        if (!/\{\{[^{}]+\}\}/.test(field.value)) failure('字段「' + key + '」引用格式不完整')
        pathsIn(field.value, visit)
      } else {
        checkFieldValue(field, literal(field.value, field, key), key)
      }
    }
    if (field.fields?.length) {
      if (role === 'variables' || field.type !== 'object') failure('只有结构化对象可以添加子字段')
      fieldCheck(field.fields, role, variables, visit, seen, depth + 1)
    }
  }
}

function knownPath(fields: DataField[] | undefined, segments: string[], prefix: string) {
  if (!fields?.length || !segments.length) return
  let children: DataField[] | undefined = fields
  if (fields[0].name === '$') children = fields[0].fields
  for (const key of segments) {
    if (!children?.length) break
    prefix += '.' + key
    const field: DataField | undefined = children.find((f) => f.name === key)
    if (!field) failure('找不到已定义的字段「' + prefix + '」')
    children = field?.fields
  }
}

export function validateBindings(def: WorkflowDefinition, errors: ValidationIssue[]) {
  const vars = def.settings.variables ?? []
  const nodes = new Map(def.nodes.map((node) => [node.id, node]))
  const message = (err: unknown) => (err instanceof Error ? err.message : '字段设置无效')
  try {
    fieldCheck(vars, 'variables', vars, () => {})
  } catch (e) {
    errors.push({ code: 'ENVIRONMENT', message: message(e) })
  }
  for (const node of def.nodes) {
    let ancestors: Set<string> | undefined
    function visit(source: string, onEdge = false) {
      for (const [key, ...parts] of expressionPaths(source, (id) => nodes.has(id))) {
        if (key === 'env') {
          if (parts[0] && !vars.some((v) => v.name === parts[0])) failure('未定义环境变量「' + parts[0] + '」')
          continue
        }
        if (key !== 'nodes' && reserved.has(key)) continue
        const id = key === 'nodes' ? parts.shift() : key
        if (!id) continue
        ancestors ??= upstreamIds(node.id, def.edges)
        if (!(onEdge && id === node.id) && !ancestors.has(id))
          failure('「' + id + '」不是当前节点的上游，请先连接或改选变量')
        knownPath(nodes.get(id)?.bindings?.outputs, parts, id)
      }
    }
    try {
      fieldCheck(node.bindings?.inputs, 'inputs', vars, visit)
      fieldCheck(node.bindings?.outputs, 'outputs', vars, visit)
      nodeExpressions(node, visit)
      for (const edge of def.edges) if (edge.source === node.id && edge.condition) visit(edge.condition, true)
    } catch (err) {
      errors.push({ code: 'INVALID_BINDING', nodeId: node.id, message: node.name + ' · ' + message(err) })
    }
  }
}
