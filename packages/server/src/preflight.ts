import { randomUUID } from 'node:crypto'
import {
  createDefaultRegistry,
  normalizeNodeType,
  scriptBinding,
  Storage,
  validateWorkflow,
  WorkflowEngine,
  type Registry,
  type ValidationIssue,
} from '@dsh-workflow/core'
import { workflowDefinitionSchema, type WorkflowDefinition, type WorkflowNode } from '@dsh-workflow/shared'
import type { WorkflowValidationResult } from './types.js'
import { StudioError } from './errors.js'
import { nextCronDate } from './schedules.js'

function issue(item: ValidationIssue) {
  return {
    ...item,
    path: item.nodeId ? 'nodes.' + item.nodeId : item.edgeId ? 'edges.' + item.edgeId : 'definition',
  }
}

export function risks(definition: WorkflowDefinition, registry: Registry): string[] {
  return definition.nodes
    .filter((node) => {
      const type = normalizeNodeType(node.type)
      const actual = registry.has(type) ? registry.get(type).definition.risk : 'high'
      return (
        node.risk === 'high' ||
        actual === 'high' ||
        !!node.config.credentialId ||
        ['file-write', 'subworkflow'].includes(type) ||
        (type === 'sqlite' && node.config.write) ||
        (type === 'http' && !['GET', 'HEAD'].includes(String(node.config.method ?? 'GET').toUpperCase()))
      )
    })
    .map((node) => node.name + ' (' + node.type + ')')
}

export function preflight(
  definition: WorkflowDefinition,
  registry: Registry,
  storage: Storage,
): WorkflowValidationResult {
  const result = validateWorkflow(definition, registry)
  const errors = result.errors.map(issue)
  const warnings = result.warnings.map(issue)
  const plan: string[] = []
  for (const node of definition.nodes) {
    const type = normalizeNodeType(node.type)
    const reject = (code: string, message: string) => errors.push(issue({ nodeId: node.id, code, message }))
    const credential = node.config.credentialId
    if (credential && !storage.getCredential(String(credential)))
      reject('CREDENTIAL_NOT_FOUND', '引用的凭据不存在，请重新选择。')
    if (type === 'subworkflow' && !storage.getWorkflow(String(node.config.workflowId)))
      reject('WORKFLOW_NOT_FOUND', '引用的子工作流不存在。')
    if (type === 'browser-script') {
      const { scriptId, scriptVersion, pageGroup } = node.config
      const script =
        typeof scriptId === 'string' && typeof scriptVersion === 'number' && Number.isSafeInteger(scriptVersion)
          ? storage.getBrowserScript(scriptId, scriptVersion)
          : null
      if (!script && scriptId && scriptVersion)
        reject('SCRIPT_NOT_FOUND', '浏览器脚本版本不存在，请重新选择脚本。')
      if (pageGroup && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(pageGroup)))
        reject('INVALID_BROWSER_SESSION', '会话名请使用字母、数字、下划线、点或短横线，且以字母或数字开头。')
      for (const [i, command] of (script?.commands ?? []).entries()) {
        if (command.operation === 'evaluate' && !registry.get('browser-evaluate').definition.available)
          warnings.push(
            issue({ nodeId: node.id, code: 'NODE_UNAVAILABLE', message: '当前浏览器未授权执行页面脚本。' }),
          )
        if (command.options?.replaySensitive || command.value === '[REDACTED]') {
          const binding = scriptBinding(node.config, command)
          if (!binding || !storage.getCredential(binding.credentialId)?.fields.includes(binding.credentialField))
            warnings.push(
              issue({
                nodeId: node.id,
                code: 'MISSING_SECURE_INPUT',
                message: node.name + ' 第 ' + (i + 1) + ' 步需要有效的凭据字段。',
              }),
            )
        }
      }
    }
    if (type === 'schedule-trigger') {
      try {
        nextCronDate(
          String(node.config.cron),
          new Date(),
          String(node.config.timezone ?? definition.settings.timezone),
        )
      } catch {
        reject('INVALID_SCHEDULE', 'Cron 表达式或时区无效。')
      }
    }
    if (type === 'event-trigger' && !String(node.config.event ?? '').trim())
      reject('INVALID_EVENT', '请输入事件名称。')
    if (type === 'interval-trigger') {
      const interval = Number(node.config.intervalMs ?? node.config.ms ?? 60_000)
      if (!Number.isFinite(interval) || interval < 1000 || interval > 86_400_000)
        reject('INVALID_INTERVAL', '触发间隔需为 1 秒到 24 小时。')
    }
    if (
      type === 'browser' &&
      node.config.operation === 'evaluate' &&
      !registry.get('browser-evaluate').definition.available
    ) {
      warnings.push(
        issue({ nodeId: node.id, code: 'NODE_UNAVAILABLE', message: '当前浏览器未授权执行页面脚本。' }),
      )
    }
    if (type.startsWith('browser') && node.config.value === '[REDACTED]' && !credential) {
      warnings.push(
        issue({ nodeId: node.id, code: 'MISSING_SECURE_INPUT', message: '录制的敏感输入需要改为凭据引用。' }),
      )
    }
    const next = definition.edges
      .filter((edge) => edge.source === node.id)
      .map(
        (edge) =>
          (edge.sourceHandle && edge.sourceHandle !== 'default' ? edge.sourceHandle + ' → ' : '') + edge.target,
      )
    plan.push(node.id + ' · ' + node.name + (next.length ? ' → ' + next.join('，') : ''))
  }
  return { valid: errors.length === 0, errors, warnings, risks: risks(definition, registry), plan }
}

export function assertRunnable(
  definition: WorkflowDefinition,
  registry: Registry,
  storage: Storage,
  confirmRisk: boolean,
  automated = false,
) {
  const result = preflight(definition, registry, storage)
  const blockers = [
    ...result.errors,
    ...result.warnings.filter((w) => ['NODE_UNAVAILABLE', 'MISSING_SECURE_INPUT'].includes(w.code ?? '')),
  ]
  if (blockers.length)
    throw new StudioError(400, 'INVALID_WORKFLOW', blockers.map((item) => item.message).join('；'), blockers)
  if (automated && result.risks?.length && !confirmRisk) {
    throw new StudioError(409, 'RISK_CONFIRMATION_REQUIRED', '请确认此版本涉及的高风险操作后再启用。', {
      risks: result.risks,
    })
  }
}

export function checkForSave(definition: WorkflowDefinition, registry: Registry, storage: Storage) {
  const result = preflight(definition, registry, storage)
  if (result.errors.length)
    throw new StudioError(
      400,
      'INVALID_WORKFLOW',
      result.errors.map((error) => error.message).join('；'),
      result.errors,
    )
}

export async function testNode(
  node: WorkflowNode,
  input: unknown,
  confirmRisk: boolean,
  registry: Registry,
  storage: Storage,
  dataDirectory: string,
  variables?:WorkflowDefinition['settings']['variables'],
) {
  const type = normalizeNodeType(node.type)
  if (
    !registry.has(type) ||
    type.endsWith('-trigger') ||
    [
      'wait',
      'human-approval',
      'subworkflow',
      'loop',
      'while',
      'for',
      'break',
      'continue',
      'parallel',
      'join',
      'merge',
      'file-write',
      'error-handler',
    ].includes(type) ||
    (type === 'sqlite' && node.config.write) ||
    (type.startsWith('browser') && !['browser-open', 'browser-navigate'].includes(type))
  ) {
    throw new StudioError(400, 'NODE_NOT_TESTABLE', '该节点依赖运行上下文或会持久写入，请在完整工作流中测试。')
  }
  const start = randomUUID()
  const definition = workflowDefinitionSchema.parse({
    name: '单节点测试',
    settings:{variables},
    nodes: [
      { id: start, type: 'manual-trigger', name: 'Input', position: { x: 0, y: 0 } },
      { ...node, onError: 'fail', timeoutMs: Math.min(node.timeoutMs, 30_000), retry: { maxAttempts: 1 } },
    ],
    edges: [{ id: randomUUID(), source: start, target: node.id }],
  })
  assertRunnable(definition, registry, storage, confirmRisk, true)
  const temporary = new Storage(':memory:', { masterKey: randomUUID() })
  const adapters = { ...registry.adapters }
  const engine = new WorkflowEngine(temporary, createDefaultRegistry({ adapters, dataDirectory }), { adapters })
  let runId: string | undefined
  try {
    if (node.config.credentialId) {
      const credential = storage.getCredential(String(node.config.credentialId), true)
      if (credential && 'values' in credential)
        temporary.saveCredential({ ...credential, fields: credential.values })
    }
    const workflow = engine.saveWorkflow(definition)
    const run = engine.startRun(workflow.id, input)
    runId = run.id
    const completed = await engine.waitForRun(run.id)
    const detail = completed.nodes.find((item) => item.nodeId === node.id)
    return {
      state: completed.state,
      durationMs: detail?.durationMs ?? completed.durationMs,
      output: detail?.output ?? null,
      error: detail?.error ?? completed.error,
    }
  } finally {
    engine.dispose()
    temporary.close()
    if (runId) await (adapters.browser as { closeRun?(id: string): Promise<void> } | undefined)?.closeRun?.(runId)
  }
}
