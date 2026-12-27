import { redactSensitive } from '@dsh-workflow/core'
import { compileActions } from './copilot-actions.js'
import { responseSignal } from './cancellation.js'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { workflowDefinitionSchema, type WorkflowDefinition } from '@dsh-workflow/shared'
import { StudioError, unavailable } from './errors.js'
import { applyJsonPatch, createJsonDiff, type JsonPatchOperation } from './json-patch.js'
import {
  copilotApplySchema,
  copilotDebugSchema,
  copilotExplainSchema,
  copilotGenerateSchema,
  copilotModifySchema,
} from './schemas.js'
import type { CopilotDebugInput, StudioServices, StudioServerOptions } from './types.js'
import { invalidAdapterResponse, parseInput } from './validation.js'

interface PendingProposal {
  definition: WorkflowDefinition
  diff: JsonPatchOperation[]
  expiresAt: number
  applying?: boolean
  target?: { workflowId: string; expectedVersion: number }
}

function definitionIssues(input: unknown): unknown {
  const result = workflowDefinitionSchema.safeParse(input)
  return result.success
    ? undefined
    : result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
        code: issue.code,
      }))
}

function extractDefinition(input: unknown): unknown {
  if (input && typeof input === 'object' && 'definition' in input) return input.definition
  return input
}

function validatedInsight(input: unknown): { explanation: string; suggestions: string[] } {
  const body = typeof input === 'string' ? { explanation: input } : input
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidAdapterResponse('DSH Copilot')
  const record = body as Record<string, unknown>
  const explanation = record.explanation ?? record.summary
  const suggestions = record.suggestions ?? []
  if (
    typeof explanation !== 'string' ||
    !explanation.trim() ||
    explanation.length > 50_000 ||
    !Array.isArray(suggestions) ||
    suggestions.length > 20 ||
    suggestions.some((item) => typeof item !== 'string' || item.length > 4000)
  ) {
    throw invalidAdapterResponse('DSH Copilot')
  }
  return { explanation, suggestions }
}

function validatedDefinition(input: unknown): WorkflowDefinition {
  const result = workflowDefinitionSchema.safeParse(extractDefinition(input))
  if (!result.success) throw invalidAdapterResponse('DSH Copilot', definitionIssues(extractDefinition(input)))
  return result.data
}

export function registerCopilotRoutes(
  app: FastifyInstance,
  services: StudioServices,
  options: StudioServerOptions,
): void {
  const proposals = new Map<string, PendingProposal>()
  const ttl = options.copilotTokenTtlMs ?? 5 * 60_000
  if (!Number.isFinite(ttl) || ttl <= 0) throw new Error('copilotTokenTtlMs must be positive')

  function copilot(): NonNullable<NonNullable<StudioServices['dsh']>['copilot']> {
    const adapter = services.dsh?.copilot
    if (!adapter) throw unavailable('DSH Copilot', 'no DSH adapter is configured')
    return adapter
  }

  async function proposal(
    definition: WorkflowDefinition,
    before: WorkflowDefinition | null,
    summary?: string,
    target?: { workflowId: string; expectedVersion: number },
    structured?: ReturnType<typeof compileActions>,
  ) {
    const checked = await services.preflight?.(definition)
    if (checked) {
      const blockers = [
        ...checked.errors,
        ...checked.warnings.filter((x) => x.code === 'NODE_UNAVAILABLE' || x.code === 'MISSING_SECURE_INPUT'),
      ]
      if (!checked.valid || blockers.length) throw invalidAdapterResponse('DSH Copilot', blockers)
    }
    if (structured && !checked) throw unavailable('Workflow validation')
    const review = {
      definition,
      ...(summary ? { summary } : {}),
      risks: checked?.risks ?? [],
      plan: checked?.plan ?? [],
      ...(structured ? { tools: structured.tools, readOnly: structured.readOnly } : {}),
    }
    if (structured?.readOnly) return { ...review, diff: [] }
    const now = Date.now()
    for (const [token, pending] of proposals) if (pending.expiresAt <= now && !pending.applying) proposals.delete(token)
    if (proposals.size >= 100) {
      const oldest = [...proposals].find(([, item]) => !item.applying)
      if (!oldest) throw new StudioError(429, 'COPILOT_BUSY', '请稍后再试。')
      proposals.delete(oldest[0])
    }
    const confirmToken = randomBytes(32).toString('base64url')
    const diff = createJsonDiff(before, definition)
    const expiresAt = now + ttl
    proposals.set(confirmToken, { definition, diff, expiresAt, target })
    return {
      ...review,
      diff,
      confirmToken,
      expiresAt: new Date(expiresAt).toISOString(),
      ...target,
    }
  }

  async function generated(operation: () => unknown, signal: AbortSignal) {
    try {
      signal.throwIfAborted()
      const output = await operation()
      signal.throwIfAborted()
      return output
    } catch (error) {
      if (error instanceof StudioError) throw error
      if (signal.aborted) throw new StudioError(499, 'REQUEST_CANCELLED', '已取消生成。')
      throw unavailable('DSH Copilot')
    }
  }

  app.post('/api/copilot/generate', async (request, reply) => {
    const signal = responseSignal(reply)
    const input = parseInput(copilotGenerateSchema, request.body)
    const nodes = await services.nodes()
    const output = await generated(
      () => copilot().generate({ ...(redactSensitive(input) as typeof input), nodes, signal }),
      signal,
    )
    if (output && typeof output === 'object' && 'actions' in output) {
      const preview = compileActions(output, input.workflow, 'generate')
      return proposal(
        validatedDefinition(preview.definition),
        preview.creation ? null : (input.workflow ?? null),
        preview.summary,
        undefined,
        preview,
      )
    }
    const definition = validatedDefinition(output)
    const summary =
      output && typeof output === 'object' && 'summary' in output && typeof output.summary === 'string'
        ? output.summary
        : undefined
    return proposal(definition, input.workflow ?? null, summary)
  })

  app.post('/api/copilot/modify', async (request, reply) => {
    const signal = responseSignal(reply)
    const input = parseInput(copilotModifySchema, request.body)
    const target =
      input.workflowId && input.expectedVersion
        ? { workflowId: input.workflowId, expectedVersion: input.expectedVersion }
        : undefined
    if (target) {
      const current = await services.workflows.get(target.workflowId)
      if (current.version !== target.expectedVersion)
        throw new StudioError(409, 'VERSION_CONFLICT', '工作流已更新，请重新加载后生成提案。')
    }
    const nodes = await services.nodes()
    const output = await generated(
      () => copilot().modify({ ...(redactSensitive(input) as typeof input), nodes, signal }),
      signal,
    )
    if (output && typeof output === 'object' && 'actions' in output) {
      const preview = compileActions(output, input.workflow, 'modify')
      return proposal(validatedDefinition(preview.definition), input.workflow, preview.summary, target, preview)
    }
    let candidate: unknown
    if (Array.isArray(output)) candidate = applyJsonPatch(input.workflow, output)
    else if (output && typeof output === 'object' && 'patch' in output)
      candidate = applyJsonPatch(input.workflow, output.patch)
    else candidate = extractDefinition(output)
    const definition = validatedDefinition(candidate)
    const summary =
      output && typeof output === 'object' && 'summary' in output && typeof output.summary === 'string'
        ? output.summary
        : undefined
    return proposal(definition, input.workflow, summary, target)
  })

  app.post('/api/copilot/explain', async (request, reply) => {
    const signal = responseSignal(reply)
    const input = parseInput(copilotExplainSchema, request.body)
    const adapter = copilot().explain
    if (!adapter) throw unavailable('DSH Copilot', 'workflow explanation is not supported')
    return validatedInsight(
      await generated(() => adapter({ ...(redactSensitive(input) as typeof input), signal }), signal),
    )
  })

  app.post('/api/copilot/debug', async (request, reply) => {
    const signal = responseSignal(reply)
    const input = parseInput(copilotDebugSchema, request.body)
    const adapter = copilot().debug
    if (!adapter) throw unavailable('DSH Copilot', 'execution diagnosis is not supported')
    let evidence: CopilotDebugInput
    if ('runId' in input || services.workflows.version) {
      if (!services.workflows.version) throw unavailable('Workflow version')
      const run = await services.runs.get('runId' in input ? input.runId : input.run.id)
      const workflow = (await services.workflows.version(run.workflowId, run.workflowVersion)).definition
      const logs: CopilotDebugInput['logs'] = []
      let after = 0
      for (;;) {
        const page = await services.runs.logs(run.id, { after, limit: 1000 })
        logs.push(...page)
        if (logs.length > 1000) logs.splice(0, logs.length - 1000)
        const last = page.at(-1)?.id ?? after
        if (last <= after || page.length < 1000) break
        after = last
      }
      evidence = { run, workflow, logs, nodeId: input.nodeId }
    } else evidence = input
    return validatedInsight(
      await generated(() => adapter({ ...(redactSensitive(evidence) as CopilotDebugInput), signal }), signal),
    )
  })

  app.post('/api/copilot/cancel', async (request, reply) => {
    const { confirmToken } = parseInput(copilotApplySchema, request.body)
    if (proposals.get(confirmToken)?.applying) throw new StudioError(409, 'ALREADY_APPLYING', '提案正在应用。')
    proposals.delete(confirmToken)
    return reply.code(204).send()
  })

  app.post('/api/copilot/apply', async (request) => {
    const { confirmToken, draftOnly } = parseInput(copilotApplySchema, request.body)
    const pending = proposals.get(confirmToken)
    if (pending?.applying) throw new StudioError(409, 'ALREADY_APPLYING', '提案正在应用。')
    if (!pending || pending.expiresAt <= Date.now()) {
      proposals.delete(confirmToken)
      throw new StudioError(409, 'CONFIRMATION_EXPIRED', '提案已过期、取消或应用，请重新生成。')
    }
    pending.applying = true
    try {
      const { definition, diff, target } = pending
      const workflow = draftOnly
        ? undefined
        : target
          ? await services.workflows.update(target.workflowId, definition, target.expectedVersion)
          : await services.workflows.create(definition)
      proposals.delete(confirmToken)
      return { definition, diff, workflow }
    } finally {
      // A persistence failure keeps the original proposal available for retry or draft recovery.
      pending.applying = false
    }
  })
}
