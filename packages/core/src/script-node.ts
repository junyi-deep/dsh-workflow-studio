import { stripVTControlCharacters } from 'node:util'
import { recordingInputPaths, recordingInputText, recordingParts } from '@dsh-workflow/shared'
import { resolveRecordingCommand } from './browser.js'
import type { BrowserAdapter, BrowserCommand } from './adapters.js'
import { WorkflowError, NodeUnavailableError, CancellationError } from './errors.js'
import type { NodeContext } from './types.js'

export type ScriptBinding = { credentialId: string; credentialField: string }

export function scriptBinding(
  config: Record<string, unknown>,
  command: BrowserCommand,
): ScriptBinding | undefined {
  const step = command.options?.recorderStepId
  const bindings = config.bindings
  if (typeof step !== 'string' || !bindings || typeof bindings !== 'object' || !Object.hasOwn(bindings, step))
    return
  const field = (bindings as Record<string, ScriptBinding>)[step]
  if (field && typeof field.credentialId === 'string' && typeof field.credentialField === 'string') return field
}

export async function executeBrowserScript(context: NodeContext, browser?: BrowserAdapter) {
  if (!browser) throw new NodeUnavailableError('browser-script', '当前未连接浏览器执行服务')
  const { scriptId, scriptVersion, pageGroup } = context.config
  if (typeof scriptId !== 'string' || typeof scriptVersion !== 'number' || !Number.isSafeInteger(scriptVersion))
    throw new WorkflowError('请先选择浏览器脚本和版本。', 'SCRIPT_REQUIRED')
  const script = context.storage.getBrowserScript(scriptId, scriptVersion)
  if (!script?.commands.length) throw new WorkflowError('浏览器脚本不存在或为空，请重新选择。', 'SCRIPT_NOT_FOUND')
  const steps = []
  const extracted: unknown[] = []
  // Validate inputs before opening a page or performing any other side effect.
  for (const path of recordingInputPaths(script.commands)) recordingInputText(context.input, path)
  const secrets = new Set<string>()
  let last: unknown
  for (const [offset, command] of script.commands.entries()) {
    if (context.signal.aborted) throw new CancellationError()
    const index = offset + 1
    const name = '第 ' + index + ' 步 · ' + command.operation
    const started = Date.now()
    try {
      // Only paths/query components can be substituted in a URL. Locators
      // and credentials are always literal; never re-render resolved values.
      const input: BrowserCommand = {
        ...(['navigate', 'open'].includes(command.operation)
          ? resolveRecordingCommand(command, context.input)
          : command),
        sessionId: String(pageGroup || 'default'),
      }
      if (['fill', 'type', 'select'].includes(input.operation)) {
        if (command.options?.replaySensitive || command.value === '[REDACTED]') {
          const binding = scriptBinding(context.config, command)
          if (!binding) throw new WorkflowError('请在节点设置绑定凭据。', 'REPLAY_SECRET_REQUIRED')
          const secret = await context.getCredential(binding.credentialId)
          const value = secret[binding.credentialField]
          if (typeof value !== 'string' || !Object.hasOwn(secret, binding.credentialField))
            throw new WorkflowError('无法读取绑定的凭据字段。', 'INVALID_CREDENTIAL_FIELD')
          input.value = value
          secrets.add(value)
        } else if (typeof input.value === 'string' || Array.isArray(input.value)) {
          const values = Array.isArray(input.value) ? input.value : [input.value]
          const expression = values.some(
            (value) =>
              typeof value === 'string' &&
              recordingParts(value).some((part) => typeof part === 'string' && part.includes('{{')),
          )
          input.value = expression
            ? context.render(input.value)
            : resolveRecordingCommand(command, context.input).value
        }
      }
      last = await browser.execute({
        runId: context.runId,
        nodeId: context.node.id,
        signal: context.signal,
        input,
      })
      if (secrets.size) last = maskBrowserSecrets(last, secrets)
      const data = last as { text?: string; elements?: unknown }
      if (input.operation === 'extract-text') extracted.push(data?.text)
      if (input.operation === 'extract-elements') extracted.push(data?.elements)
      const durationMs = Date.now() - started
      steps.push({ index, operation: input.operation, durationMs, output: last })
      context.logger.info(name + ' 完成', { durationMs })
    } catch (error) {
      if (context.signal.aborted) throw new CancellationError()
      const message = command.options?.replaySensitive
        ? '敏感输入未完成，请检查定位器和凭据绑定。'
        : error instanceof Error
          ? stripVTControlCharacters(String(maskBrowserSecrets(error.message, secrets)))
          : '浏览器操作未完成。'
      throw new WorkflowError(name + ' 失败。' + message, 'BROWSER_STEP_FAILED')
    }
  }
  return { output: { scriptId, scriptVersion, name: script.name, steps, last, extracted } }
}

/** A page can echo entered text in its URL, extraction or error. */
export function maskBrowserSecrets(data: unknown, secrets: Iterable<string>): unknown {
  const variants = new Set<string>()
  for (const value of secrets) {
    if (!value) continue
    variants.add(value)
    variants.add(new URLSearchParams({ v: value }).toString().slice(2))
    try {
      variants.add(encodeURIComponent(value))
    } catch {
      // Malformed UTF-16 still needs masking in raw and form-encoded text.
    }
  }
  const tokens = [...variants].sort((a, b) => b.length - a.length)
  if (!tokens.length) return data
  function mask(text: string) {
    // Keep redaction markers outside replacement input, including when a
    // short credential is itself a substring of the marker.
    let parts = [text]
    for (const token of tokens) if (text.includes(token)) parts = parts.flatMap((part) => part.split(token))
    return parts.join('[REDACTED]')
  }
  function visit(value: unknown): unknown {
    if (typeof value === 'string') return mask(value)
    if (Array.isArray(value)) return value.map(visit)
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v)]))
    return value
  }
  return visit(data)
}
