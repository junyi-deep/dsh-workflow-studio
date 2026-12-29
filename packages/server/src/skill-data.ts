import {
  REDACTION_PLACEHOLDER,
  normalizeNodeType,
  redactSensitive,
  type BrowserRecording,
} from '@dsh-workflow/core'
import {
  normalizeRecordingUrl,
  recordingInputPaths,
  type WorkflowDefinition,
  type DataField,
} from '@dsh-workflow/shared'
import { StudioError } from './errors.js'

const privateField =
  /pass(word|wd|phrase)?|secret|token|api[-_\s]?key|authorization|cookie|credential|private[-_\s]?key|one[-_\s]?time[-_\s]?code|密码|验证码|口令|密钥|令牌/i
const connection =
  /^(?:cdp(?:endpoint|url|address)?|websocketdebuggerurl|debuggeraddress|sessionid|conversationid|connectionstring|encryptedfields)$/i
const masked = REDACTION_PLACEHOLDER

// Query names have a different meaning from config.code, config.auth and wait.key.
export function isSensitiveQueryKey(key: string) {
  let decoded = key
  try {
    decoded = decodeURIComponent(key)
  } catch {
    // Some URL templates contain literal percent signs.
  }
  return /(?:pass(?:word|wd|phrase)?|secret|token|api[-_ ]?key|session(?:[-_]?id)?|signature|credential|authorization|cookie|^key|^auth|^code|^sig)$/i.test(
    decoded,
  )
}

// Only an exact lookup is a reference. A quoted value or literal inside an
// expression might itself be a secret, so never exempt arbitrary template text.
const reference = /^\{\{\s*(?:input|item|vars|nodes)(?:\.[\w$]+|\[\d+\])*\s*\}\}$/

// No downloaded artifact should depend on a connected tab, an HTTP auth
// header or an environment-specific credential ID. Text is still user data,
// so reviewers must check business information before sending a package.
export function cleanText(value: string, source = false) {
  return value
    .replace(/(?:wss?|https?):\/\/[^\s"'<>]*\/devtools\/browser\/[^\s"'<>]*/gi, masked)
    .replace(/(https?:\/\/)[^/\s@]*:[^/\s@]*@/gi, '$1')
    .replace(
      /([?&#])([^?&#=\s"'<>]+)=(\{\{[^{}&#]*\}\}(?=[&#\s"'<>]|$)|[^&#\s"'<>]*)/g,
      (match, separator, key, content) =>
        isSensitiveQueryKey(key) && !reference.test(content) ? separator + key + '=' + masked : match,
    )
    .replace(/((?:Bearer|Basic)\s+)[a-z0-9._~+/=-]+/gi, '$1' + masked)
    .replace(
      /((?:password|passwd|passphrase|secret|api[-_\s]?key|token|authorization|private[-_\s]?key|cookie|cdpEndpoint|密钥|口令|密码)["']?\s*(?:(?::\s*\w+\s*)?=(?![=>])|:)\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60|\{\{[^{}]*\}\}|[^\s,;"'\x60&#}]+)/gi,
      (match, prefix, content) => {
        // Comparisons and references in predicates and script source carry no literal secret.
        if (
          reference.test(content) ||
          /^(?:input|item|ctx|context|process\.env)(?:\.[\w$]+|\[\d+\])+$/.test(content) ||
          (source &&
            /^(?:(?:input|item|ctx|context|process\.env)(?:\?\.|\.|\[)|(?:string|number|boolean|unknown|any|str|bytes|int|bool)\b)/.test(
              content,
            ))
        )
          return match
        const quote = /^["'\x60]/.test(content) ? content[0] : ''
        return prefix + quote + masked + quote
      },
    )
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, masked)
    .replace(/\b(?:sk-|ghp_|xoxb-)[\w-]{16,}/g, masked)
}

function sanitize<T>(value: T): T {
  const cleaned = redactSensitive(value)
  return JSON.parse(
    JSON.stringify(cleaned, (key, item) => {
      if (connection.test(key)) return undefined
      if (/^(?:api key|private key|密码|密钥|验证码|令牌|口令)$/i.test(key)) return masked
      if (
        item &&
        typeof item === 'object' &&
        (item.sensitive || item.redacted || item.isSensitive || item.inputType === 'password')
      ) {
        for (const field of ['value', 'text', 'input']) if (Object.hasOwn(item, field)) item[field] = masked
      }
      return typeof item === 'string' ? cleanText(item, key === 'code') : item
    }),
  )
}

export function cleanWorkflow(definition: WorkflowDefinition, aliases: Map<string, string>) {
  const safe = sanitize(definition)
  function cleanFields(fields?: DataField[]) {
    for (const field of fields ?? []) {
      if (field.value && !reference.test(field.value)) {
        if (
          /^(?:pass|password|passwd|passphrase|secret|api[-_]?key|private[-_]?key|authorization|cookie|.*token|密码|验证码|口令|密钥|令牌)$/i.test(
            field.name,
          )
        )
          field.value = masked
        else if (['record', 'object', 'array', 'any'].includes(field.type)) {
          try {
            const parsed = JSON.parse(field.value)
            if (parsed && typeof parsed === 'object') field.value = JSON.stringify(sanitize(parsed))
          } catch {
            /* A template can be a valid run-time object even if it is not JSON yet. */
          }
        }
      }
      cleanFields(field.fields)
    }
  }
  cleanFields(safe.settings.variables)
  delete safe.settings.workspaceId
  delete safe.settings.sessionId
  function bind(config: unknown) {
    if (!config || typeof config !== 'object' || !('credentialId' in config)) return
    const id = config.credentialId
    if (typeof id !== 'string' || !id) {
      delete (config as Record<string, unknown>).credentialId
      return
    }
    if (!aliases.has(id)) aliases.set(id, 'credential-' + (aliases.size + 1))
    config.credentialId = aliases.get(id)
  }
  for (const [index, { config, type }] of safe.nodes.entries()) {
    cleanFields(safe.nodes[index].bindings?.inputs)
    cleanFields(safe.nodes[index].bindings?.outputs)
    const kind = normalizeNodeType(type)
    const original = definition.nodes[index].config
    // parentId and runId can be business fields in input, templates and HTTP bodies.
    if (kind === 'agent' || kind === 'skill') delete config.parentId
    if (kind === 'http' && config.query && typeof config.query === 'object') {
      const query = config.query as Record<string, unknown>
      for (const key of Object.keys(query)) {
        if (!isSensitiveQueryKey(key)) continue
        const value = (original.query as Record<string, unknown>)[key]
        query[key] = typeof value === 'string' && reference.test(value) ? value : masked
      }
    }
    // A step ID such as "password" is a map key, not a stored password.
    if (kind === 'browser-script' && original.bindings && typeof original.bindings === 'object') {
      const bindings = Object.entries(original.bindings).flatMap(([id, binding]) => {
        if (typeof binding?.credentialId !== 'string' || typeof binding?.credentialField !== 'string') return []
        return [[id, { credentialId: binding.credentialId, credentialField: binding.credentialField }]]
      })
      config.bindings = Object.fromEntries(bindings)
    }
    bind(config)
    if (config.bindings && typeof config.bindings === 'object')
      for (const binding of Object.values(config.bindings)) bind(binding)
    if (
      kind.startsWith('browser') &&
      (config.credentialId || privateField.test(String((config.locator as { value?: string })?.value ?? ''))) &&
      'value' in config
    )
      config.value = masked
  }
  return safe
}

const operations = new Set([
  'open',
  'navigate',
  'fill',
  'type',
  'select',
  'click',
  'double-click',
  'check',
  'wait',
  'scroll',
  'screenshot',
  'extract-text',
  'extract-elements',
])
const locatorKinds = new Set(['locator', 'getByRole', 'getByLabel', 'getByText', 'getByPlaceholder'])
export function cleanRecording(recording: BrowserRecording) {
  const safe = sanitize(recording)
  const invalid = () =>
    new StudioError(
      400,
      'INVALID_SKILL_RECORDING',
      '请检查录制步骤、网址和定位器。Skill 不支持上传、下载、关闭页面或执行任意页面脚本。',
    )
  const checkUrl = (address: string) => {
    try {
      normalizeRecordingUrl(address, (s) => s)
    } catch {
      throw invalid()
    }
    if (!URL.canParse(address) || !['https:', 'http:'].includes(new URL(address).protocol)) throw invalid()
  }
  if (safe.initialUrl) checkUrl(safe.initialUrl)
  safe.name = safe.name.trim()
  if (
    !safe.name ||
    safe.name.length > 160 ||
    !safe.steps.length ||
    new Set(safe.steps.map((s) => s.id)).size !== safe.steps.length
  )
    throw invalid()
  for (const step of safe.steps) {
    delete step.network
    if (step.operation !== 'navigate' && step.operation !== 'open') delete step.url
    if (!operations.has(step.operation)) throw invalid()
    if (step.operation === 'navigate' || (step.operation === 'open' && step.url !== undefined))
      checkUrl(step.url ?? '')
    if (step.locator && (!locatorKinds.has(step.locator.kind) || !step.locator.value.trim())) throw invalid()
    if (['wait', 'scroll'].includes(step.operation) && !step.locator) {
      const numeric = Number(step.value)
      if (
        step.value === '' ||
        !Number.isFinite(numeric) ||
        (step.operation === 'wait' && (numeric < 0 || numeric > 30000))
      )
        throw invalid()
    }
    if (
      ['fill', 'type', 'select', 'click', 'double-click', 'check', 'extract-elements'].includes(step.operation) &&
      !step.locator
    )
      throw invalid()
    if (step.sensitive && !['fill', 'type'].includes(step.operation)) throw invalid()
    if (
      ['fill', 'type'].includes(step.operation) &&
      (step.sensitive || step.value === masked || privateField.test(step.locator?.value ?? ''))
    ) {
      step.sensitive = true
      step.value = masked
    }
    // Never use the sender's path when someone runs the extracted script.
    if (step.operation === 'screenshot')
      step.value = { fullPage: (step.value as { fullPage?: unknown })?.fullPage === true }
  }
  try {
    recordingInputPaths([{ operation: 'navigate', url: safe.initialUrl }, ...safe.steps])
  } catch {
    throw invalid()
  }
  return safe
}
