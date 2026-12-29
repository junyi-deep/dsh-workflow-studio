// A recording may be replayed without a workflow. Its portable parameters
// are plain paths, never JavaScript expressions or executable substitutions.
export class RecordingInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RecordingInputError'
  }
}

const blocked = /^(?:__proto__|prototype|constructor)$/
const secret =
  /(?:^|\.)(?:pwd|pass|pin|otp)(?:\.|$)|password|passwd|passphrase|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key|密码|口令|密钥|验证码|令牌/i
const pathPattern = /^[\p{L}_][\p{L}\d_]*(?:\.(?:[\p{L}_][\p{L}\d_]*|\d+)){0,15}$/u

export function recordingPathError(path: string) {
  if (
    !path ||
    path.length > 128 ||
    !pathPattern.test(path) ||
    path.split('.').some((p) => blocked.test(p) || p.length > 80)
  )
    return '请输入参数名，例如 user.name。可使用字母、数字、下划线和点，首字符不能是数字。'
  if (secret.test(path)) return '密码、验证码和密钥请改用敏感输入，并在工作流中绑定凭据。'
}

type Part = string | { path: string }
export function recordingParts(value: string): Part[] {
  const parts: Part[] = []
  let offset = 0
  for (const match of value.matchAll(/\{\{\s*input\s*\.\s*([^{}]*?)\s*\}\}/gu)) {
    const path = match[1]!.trim().replace(/\[(\d+)\]/g, '.$1')
    if (!pathPattern.test(path) && /[+*/?()|&!<>=]/.test(path)) continue // older workflow expressions
    const error = recordingPathError(path)
    if (error) throw new RecordingInputError(error)
    parts.push(value.slice(offset, match.index), { path })
    offset = match.index + match[0].length
  }
  parts.push(value.slice(offset))
  if (parts.some((part) => typeof part === 'string' && /\{\{\s*input\s*\.[^{}]*$/.test(part)))
    throw new RecordingInputError('脚本参数引用不完整，请使用 {{input.参数名}}。')
  return parts
}

type PortableStep = { operation: string; value?: unknown; url?: string; sensitive?: boolean }

export function recordingInputPaths(steps: readonly PortableStep[]) {
  const names = new Set<string>()
  for (const step of steps) {
    if (step.sensitive) continue
    const values = ['open', 'navigate'].includes(step.operation)
      ? [step.url]
      : ['fill', 'type', 'select'].includes(step.operation)
        ? Array.isArray(step.value)
          ? step.value
          : [step.value]
        : []
    for (const value of values) {
      if (typeof value !== 'string') continue
      for (const part of recordingParts(value)) if (typeof part !== 'string') names.add(part.path)
    }
  }
  for (const path of names) {
    const tokens = path.split('.')
    while (tokens.length > 1) {
      tokens.pop()
      if (names.has(tokens.join('.')))
        throw new RecordingInputError('参数 input.' + tokens.join('.') + ' 不能同时作为文本和对象使用。')
    }
  }
  return [...names]
}

// Preserve placeholders through URL parsing, which otherwise percent-encodes
// braces. The browser target must never depend on an untrusted runtime value.
export function normalizeRecordingUrl(template: string, sanitize: (url: string) => string) {
  if (!template.includes('{{')) return sanitize(template)
  const authority = /^https?:\/\/[^/?#\\]+/i.exec(template)?.[0]
  if (!authority || /[{}\s]/.test(authority) || template.includes('\\'))
    throw new RecordingInputError('网址参数只能放在固定域名后的路径、查询或片段中。')
  // URL canonicalization lowercases hostnames and may decode escaped query
  // parts. Pick a marker absent from both the literal and decoded text.
  let prefix = 'dwsinput'
  const original = new URLSearchParams('v=' + template.replaceAll('&', '%26')).get('v')!.toLowerCase()
  while (original.includes(prefix)) prefix += 'x'
  const paths: string[] = []
  const prepared = recordingParts(template)
    .map((part) => {
      if (typeof part === 'string') {
        if (part.includes('{{') || part.includes('}}'))
          throw new RecordingInputError('网址参数请使用 {{input.参数名}}。')
        return part
      }
      paths.push(part.path)
      return prefix + paths.length + 'end'
    })
    .join('')
  const safe = sanitize(prepared)
  if (new URL(safe).origin !== new URL(authority).origin)
    throw new RecordingInputError('网址参数不能改变目标站点。')
  return safe.replace(new RegExp(prefix + '(\\d+)end', 'g'), (token, index: string) => {
    const path = paths[Number(index) - 1]
    return path ? '{{input.' + path + '}}' : token
  })
}

export function recordingInputText(input: unknown, path: string) {
  let value = input
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key) || blocked.test(key))
      throw new RecordingInputError('缺少脚本参数 input.' + path + '，请补全节点输入。')
    value = (value as Record<string, unknown>)[key]
  }
  if (!['string', 'boolean', 'number'].includes(typeof value))
    throw new RecordingInputError('脚本参数 input.' + path + ' 需要文本、数值或布尔值。')
  return String(value)
}

export function recordingText(template: string, input: unknown, url = false) {
  return recordingParts(template)
    .map((part) => {
      if (typeof part === 'string') return part
      const value = recordingInputText(input, part.path)
      return url ? encodeURIComponent(value) : value
    })
    .join('')
}
