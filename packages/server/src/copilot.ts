import { testProposal } from './proposal-test.js'
import { modelContext, forModel } from './copilot-context.js'
import { compileActions } from './copilot-actions.js'
import { responseSignal } from './cancellation.js'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { workflowDefinitionSchema, workflowNodeSchema, type WorkflowDefinition } from '@dsh-workflow/shared'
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

// Add boundaries before generating the diff and token. Never guess which arm
// of a branching node to connect or rewrite an existing workflow's topology.
function completeNewWorkflow(definition: WorkflowDefinition) {
  const { nodes, edges } = definition
  const ids = new Set([...nodes, ...edges].map((item) => item.id))
  function allocate(base: string) {
    let key = base
    for (let i = 1; ids.has(key); i++) key = base + '_' + i
    ids.add(key)
    return key
  }
  const incoming = new Set(edges.filter((e) => e.targetHandle !== 'next').map((e) => e.target))
  const roots = nodes.filter((n) => !incoming.has(n.id))
  if (!nodes.some((n) => n.type.endsWith('-trigger')) && (roots.length === 1 || !nodes.length)) {
    const root = roots[0]
    const id = allocate('start')
    nodes.unshift(
      workflowNodeSchema.parse({
        id,
        type: 'manual-trigger',
        name: '开始',
        position: { x: root ? root.position.x - 288 : 84, y: root?.position.y ?? 120 },
      }),
    )
    if (root) edges.push({ id: allocate('entry_link'), source: id, target: root.id })
  }
  const outgoing = new Set(edges.map((e) => e.source))
  const tails = nodes.filter((n) => !outgoing.has(n.id))
  const tail = tails[0]
  if (
    !nodes.some((n) => n.type === 'end') &&
    tails.length === 1 &&
    tail.onError !== 'error-branch' &&
    !['if', 'switch', 'loop', 'while', 'for', 'human-approval', 'ai-decision'].includes(tail.type)
  ) {
    const id = allocate('end')
    nodes.push(
      workflowNodeSchema.parse({
        id,
        type: 'end',
        name: '结束',
        position: { x: tail.position.x + 288, y: tail.position.y },
      }),
    )
    edges.push({ id: allocate('exit_link'), source: tail.id, target: id })
  }
  return workflowDefinitionSchema.parse(definition)
}

interface ProposalTarget {
  workflowId: string
  expectedVersion: number
}

interface PendingProposal {
  definition: WorkflowDefinition
  diff: JsonPatchOperation[]
  expiresAt: number
  applying?: boolean
  target?: ProposalTarget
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
    target?: ProposalTarget,
    structured?: ReturnType<typeof compileActions>,
  ) {
    // Host bindings belong to the user. Generated definitions and patches cannot redirect them.
    for (const key of ['workspaceId', 'sessionId'] as const) {
      const id = before?.settings[key]
      if (id) definition.settings[key] = id
      else delete definition.settings[key]
    }
    if (!before && !structured?.readOnly && services.preflight) definition = completeNewWorkflow(definition)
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
    for (const [token, pending] of proposals)
      if (pending.expiresAt <= now && !pending.applying) proposals.delete(token)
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

  async function checkedTarget({ workflowId, expectedVersion }: Partial<ProposalTarget>) {
    if (workflowId === undefined || expectedVersion === undefined) return undefined
    const current = await services.workflows.get(workflowId)
    if (current.version !== expectedVersion)
      throw new StudioError(409, 'VERSION_CONFLICT', '工作流已更新，请重新加载后生成提案。')
    return { workflowId, expectedVersion }
  }

  function actionProposal(
    output: unknown,
    workflow: WorkflowDefinition | undefined,
    mode: 'generate' | 'modify',
    target?: ProposalTarget,
  ) {
    const preview = compileActions(output, workflow, mode)
    return proposal(
      validatedDefinition(preview.definition),
      preview.creation ? null : (workflow ?? null),
      preview.summary,
      target,
      preview,
    )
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

  app.get('/api/copilot/library', async () => services.workflows.outlines?.() ?? [])

  const nodeCatalog = async () =>
    (await services.nodes()).filter((n) => n.category !== 'browser' || n.type === 'browser-script')

  function chatAnswer(output: unknown, analysisOnly?: boolean) {
    if (output && typeof output === 'object' && 'answer' in output) {
      const { explanation } = validatedInsight(output.answer)
      return { readOnly: true, summary: explanation }
    }
    if (analysisOnly) throw invalidAdapterResponse('DSH Copilot')
  }

  app.post('/api/copilot/generate', async (request, reply) => {
    const signal = responseSignal(reply)
    const input = parseInput(copilotGenerateSchema, request.body)
    const nodes = await nodeCatalog()
    const context = await modelContext(services, input, nodes)
    const output = await generated(() => copilot().generate({ ...context, nodes, signal }), signal)
    const answer = chatAnswer(output, input.analysisOnly)
    if (answer) return answer
    if (output && typeof output === 'object' && 'actions' in output)
      return actionProposal(output, input.workflow, 'generate')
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
    const target = await checkedTarget(input)
    const nodes = await nodeCatalog()
    const context = await modelContext(services, input, nodes)
    const output = await generated(() => copilot().modify({ ...context, nodes, signal }), signal)
    const answer = chatAnswer(output, input.analysisOnly)
    if (answer) return answer
    if (output && typeof output === 'object' && 'actions' in output)
      return actionProposal(output, input.workflow, 'modify', target)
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
    const context = await modelContext(services, input, await nodeCatalog())
    return validatedInsight(await generated(() => adapter({ ...context, signal }), signal))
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
    return validatedInsight(await generated(() => adapter({ ...forModel(evidence), signal }), signal))
  })

  app.post('/api/copilot/cancel', async (request, reply) => {
    const { confirmToken } = parseInput(copilotApplySchema, request.body)
    if (proposals.get(confirmToken)?.applying) throw new StudioError(409, 'ALREADY_APPLYING', '提案正在应用。')
    proposals.delete(confirmToken)
    return reply.code(204).send()
  })

  app.post('/api/copilot/test', async (request) => {
    const { confirmToken } = parseInput(copilotApplySchema, request.body)
    const pending = proposals.get(confirmToken)
    if (!pending || pending.expiresAt <= Date.now() || pending.applying)
      throw new StudioError(409, 'CONFIRMATION_EXPIRED', '请重新生成提案。')
    return testProposal(pending.definition)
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
