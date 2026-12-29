import { z } from 'zod'

export const dataTypes = ['string', 'number', 'boolean', 'array', 'object', 'record', 'any'] as const
export type DataType = (typeof dataTypes)[number]
export interface DataField {
  name: string
  type: DataType
  required?: boolean
  value?: string
  fields?: DataField[]
  assign?: string
}

export const dataFieldSchema: z.ZodType<DataField> = z.lazy(() =>
  z.object({
    name: z.string().max(80),
    type: z.enum(dataTypes),
    required: z.boolean().optional(),
    value: z.string().max(65536).optional(),
    fields: z.array(dataFieldSchema).max(100).optional(),
    assign: z.string().max(80).optional(),
  }),
)
export const bindingsSchema = z.object({
  inputs: z.array(dataFieldSchema).max(100).optional(),
  outputs: z.array(dataFieldSchema).max(100).optional(),
})
export const safeName = (key: string) =>
  /^[\p{L}_][\p{L}\p{N}_]*$/u.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key)
export const fieldTypes: Record<DataType, string> = {
  string: '文本',
  number: '数值',
  boolean: '布尔',
  array: '数组',
  object: '对象',
  record: 'Object · 自由结构',
  any: '任意类型',
}

// Exclude loop returns. Being further left on the canvas does not make a node an ancestor.
export function upstreamIds(
  id: string,
  edges: readonly { target: string; source: string; targetHandle?: string | null }[],
) {
  const incoming = new Map<string, string[]>()
  for (const e of edges) {
    if (e.targetHandle === 'next') continue
    const prev = incoming.get(e.target) ?? []
    prev.push(e.source)
    incoming.set(e.target, prev)
  }
  const seen = new Set([id])
  for (const target of seen) for (const source of incoming.get(target) ?? []) seen.add(source)
  seen.delete(id)
  return seen
}

export function parseFieldValue(value: string, type: DataType): unknown {
  if (value === '') return undefined
  if (type === 'string') return value
  if (type === 'any') {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  return JSON.parse(value)
}
export function checkFieldValue(field: DataField, value: unknown, path: string) {
  const empty =
    value == null ||
    (typeof value === 'string' && !value.trim()) ||
    (Array.isArray(value) && !value.length) ||
    (value !== null && typeof value === 'object' && !Object.keys(value).length)
  if (field.required && empty) throw Error('「' + path + '」不能为空')
  if (value == null) return
  const t = field.type
  const match =
    t === 'any' ||
    (t === 'array'
      ? Array.isArray(value)
      : t === 'object' || t === 'record'
        ? typeof value === 'object' && !Array.isArray(value)
        : typeof value === t && (t !== 'number' || Number.isFinite(value)))
  if (!match) throw Error('「' + path + '」应为' + fieldTypes[t])
}

const privateKey =
  /(?:^pass$|password|passwd|passphrase|secret|token|api[-_]?key|authorization|cookie|private[-_]?key|密码|口令|密钥|令牌)/i
export function hasPrivateLiteral(name: string, value: string) {
  if (!value) return false
  const reference = /^\s*\{\{\s*[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}\p{N}_$]+|\[(?:\d+|"[\w-]+")\])*\s*\}\}\s*$/u
  if (privateKey.test(name) && !reference.test(value)) return true
  // Also catch incomplete JSON in local editor drafts before the form is valid.
  return (
    /"([^"\\]+)"\s*:/.test(value) &&
    [...value.matchAll(/"([^"\\]+)"\s*:/g)].some((match) => privateKey.test(match[1]))
  )
}

export function fieldProblem(
  f: DataField,
  items: DataField[],
  environment: boolean,
  level = 0,
): string | undefined {
  if (!f.name) return '请填写字段名'
  if (f.name === '$') {
    if (environment || items.length !== 1 || level > 0) return '$ 只能作为唯一顶层输入或输出'
  } else if (!safeName(f.name)) return '名称以中文、字母或下划线开头'
  if (items.filter((item) => item.name === f.name).length > 1) return '名称重复'
  if (!f.value) return
  if (hasPrivateLiteral(f.name, f.value)) return '请用凭据绑定，勿保存明文'
  if (!environment && f.value.includes('{{')) {
    if (!/\{\{[^{}]+\}\}/.test(f.value)) return '引用格式不完整'
  } else {
    try {
      checkFieldValue(f, parseFieldValue(f.value, f.type), f.name)
    } catch {
      return '请填写有效的' + fieldTypes[f.type]
    }
  }
}
