import { stripVTControlCharacters } from 'node:util'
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
  let last: unknown
  for (const [offset, command] of script.commands.entries()) {
    if (context.signal.aborted) throw new CancellationError()
    const index = offset + 1
    const name = '第 ' + index + ' 步 · ' + command.operation
    const started = Date.now()
    try {
      // Interpret only authored text values. Locators, URLs and credentials stay literal.
      const input: BrowserCommand = { ...command, sessionId: String(pageGroup || 'default') }
      if (['fill', 'type', 'select'].includes(input.operation)) {
        if (command.options?.replaySensitive || command.value === '[REDACTED]') {
          const binding = scriptBinding(context.config, command)
          if (!binding) throw new WorkflowError('请在节点设置绑定凭据。', 'REPLAY_SECRET_REQUIRED')
          const secret = await context.getCredential(binding.credentialId)
          const value = secret[binding.credentialField]
          if (typeof value !== 'string' || !Object.hasOwn(secret, binding.credentialField))
            throw new WorkflowError('无法读取绑定的凭据字段。', 'INVALID_CREDENTIAL_FIELD')
          input.value = value
        } else if (typeof input.value === 'string') {
          input.value = context.render(input.value)
        }
      }
      last = await browser.execute({
        runId: context.runId,
        nodeId: context.node.id,
        signal: context.signal,
        input,
      })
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
          ? stripVTControlCharacters(error.message)
          : '浏览器操作未完成。'
      throw new WorkflowError(name + ' 失败。' + message, 'BROWSER_STEP_FAILED')
    }
  }
  return { output: { scriptId, scriptVersion, name: script.name, steps, last, extracted } }
}
