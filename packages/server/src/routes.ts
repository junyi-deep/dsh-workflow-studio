import { registerWorkspaceRoutes } from './workspaces.js'
import { WorkflowError, type BrowserCommand, type BrowserRecording } from '@dsh-workflow/core'
import { z } from 'zod'
import { registerSkillRoutes } from './skill-export.js'
import { CronExpressionParser } from 'cron-parser'
import { nextCronDate } from './schedules.js'
import { responseSignal } from './cancellation.js'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { browserProblem, batchRunInputSchema, codeModeSchema, credentialSchema, type Credential } from '@dsh-workflow/shared'
import { isLoopbackHostname } from './security.js'
import { errorBody, StudioError, unavailable } from './errors.js'
import {
  activationSchema,
  deleteOptionsSchema,
  statsQuerySchema,
  nodeTestSchema,
  schedulePatchSchema,
  browserGenerateSchema,
  browserReplaySchema,
  browserSessionSchema,
  browserStartSchema,
  browserStepsQuerySchema,
  approvalInputSchema,
  batchRunActionSchema,
  eventTriggerInputSchema,
  signalInputSchema,
  webhookParamsSchema,
  createCredentialInputSchema,
  createWorkflowInputSchema,
  idParamsSchema,
  logQuerySchema,
  nodeRunParamsSchema,
  runQuerySchema,
  runWorkflowInputSchema,
  retryFromSchema,
  scheduleCreateInputSchema,
  updateWorkflowInputSchema,
  versionParamsSchema,
  workflowQuerySchema,
} from './schemas.js'
import type { BrowserServices, StudioServices } from './types.js'
import { invalidAdapterResponse, parseInput } from './validation.js'

function localSettings(request: FastifyRequest) {
  const site = request.headers['sec-fetch-site']
  return (
    isLoopbackHostname(request.ip.replace(/^::ffff:/, '')) &&
    request.headers['x-studio-remote'] !== '1' &&
    (!site || site === 'same-origin' || site === 'none')
  )
}

function credentialMetadata(input: Credential): Credential {
  const result = credentialSchema.safeParse(input)
  if (!result.success) throw invalidAdapterResponse('Credential service')
  // The shared schema intentionally strips secret values and unknown adapter fields.
  return result.data
}

export function registerRestRoutes(app: FastifyInstance, services: StudioServices): void {
  registerWorkspaceRoutes(app, services)
  registerSkillRoutes(app, services)
  const automation = services.dsh?.automation
  const endpoint = '/api/copilot/automation'
  app.get(endpoint, async () => (automation ? automation.status() : { available: false }))
  app.post(endpoint, async (request, reply) => {
    if (!automation) throw unavailable('Claude Code')
    const input = parseInput(
      z.strictObject({
        prompt: z.string().trim().min(1).max(4000),
        url: z.string().trim().min(1).max(2048),
        confirm: z.literal(true),
      }),
      request.body,
    )
    return reply.code(202).send(await automation.start(input, services))
  })
  app.post(endpoint + '/cancel', async (request) => {
    if (!automation) throw unavailable('Claude Code')
    return automation.cancel(parseInput(z.strictObject({ id: z.string().uuid() }), request.body).id)
  })
  app.get('/api/health', async () => ({ status: 'ok', timestamp: new Date().toISOString() }))
  app.get('/api/capabilities', async (request, reply) => {
    reply.header('cache-control', 'no-store')
    const caps = await services.capabilities()
    if (caps.codeSettings && !localSettings(request))
      return { ...caps, codeSettings: { ...caps.codeSettings, locked: 'remote' } }
    return caps
  })
  app.patch('/api/settings/code', async (request) => {
    if (!localSettings(request)) throw new StudioError(403, 'LOCAL_ONLY', '只能在本机切换代码执行模式。')
    if (!services.setCodeMode) throw unavailable('Code execution settings')
    const input = parseInput(
      z.strictObject({ mode: codeModeSchema, confirmNative: z.boolean().default(false) }),
      request.body,
    )
    return services.setCodeMode(input.mode, input.confirmNative)
  })
  app.get('/api/stats', async (request) => services.stats(parseInput(statsQuerySchema, request.query).timezone))
  app.get('/api/nodes', async () => services.nodes())

  app.post('/api/nodes/test', async (request) => {
    if (!services.testNode) throw unavailable('Node testing')
    const { node, input, confirmRisk, variables } = parseInput(nodeTestSchema, request.body)
    return services.testNode(node, input, confirmRisk, variables)
  })
  app.post('/api/workflows/validate', async (request) => {
    if (!services.preflight) throw unavailable('Workflow validation')
    const { definition } = parseInput(createWorkflowInputSchema, request.body)
    return services.preflight(definition)
  })

  app.get('/api/workflows', async (request) => {
    return services.workflows.list(parseInput(workflowQuerySchema, request.query))
  })

  app.post('/api/workflows', async (request, reply) => {
    const { definition, draftSessionKey } = parseInput(createWorkflowInputSchema, request.body)
    const workflow = await services.workflows.create(definition, draftSessionKey)
    return reply.code(201).send(workflow)
  })

  app.get('/api/workflows/:id', async (request) => {
    const { id } = parseInput(idParamsSchema, request.params)
    return services.workflows.get(id)
  })

  app.patch('/api/workflows/:id', async (request) => {
    const { id } = parseInput(idParamsSchema, request.params)
    const { definition, expectedVersion, preserveAutomation } = parseInput(updateWorkflowInputSchema, request.body)
    return services.workflows.update(id, definition, expectedVersion, preserveAutomation)
  })

  app.delete('/api/workflows/:id', async (request, reply) => {
    const { id } = parseInput(idParamsSchema, request.params)
    await services.workflows.delete(id, parseInput(deleteOptionsSchema, request.query))
    return reply.code(204).send()
  })

  app.get('/api/workflows/:id/impact', async (request) => {
    if (!services.workflows.impact) throw unavailable('Workflow usage')
    return services.workflows.impact(parseInput(idParamsSchema, request.params).id)
  })
  app.post('/api/workflows/:id/activation', async (request) => {
    if (!services.workflows.activate) throw unavailable('Automatic triggers')
    const { id } = parseInput(idParamsSchema, request.params)
    const { expectedVersion, enabled, confirmRisk } = parseInput(activationSchema, request.body)
    return services.workflows.activate(id, expectedVersion, enabled, confirmRisk)
  })
  app.get('/api/workflows/:id/versions/:version', async (request) => {
    if (!services.workflows.version) throw unavailable('Workflow version')
    const { id, version } = parseInput(versionParamsSchema, request.params)
    return services.workflows.version(id, version)
  })

  app.post('/api/workflows/:id/validate', async (request) => {
    const { id } = parseInput(idParamsSchema, request.params)
    return services.workflows.validate(id)
  })

  app.post('/api/workflows/:id/run', async (request, reply) => {
    const { id } = parseInput(idParamsSchema, request.params)
    const input = parseInput(
      runWorkflowInputSchema.extend({ desktopTicket: z.string().uuid().optional() }),
      request.body ?? {},
    )
    if (input.desktopTicket && !localSettings(request))
      throw new StudioError(403, 'LOCAL_ONLY', '内置浏览器仅支持本机桌面工作台。')
    const run = await services.workflows.run(id, input)
    return reply.code(202).send(run)
  })

  app.get('/api/runs', async (request) => services.runs.list(parseInput(runQuerySchema, request.query)))

  app.post('/api/runs/batch', async (request) => {
    const input = parseInput(batchRunInputSchema, request.body)
    const results: Array<Record<string, unknown>> = new Array(input.items.length)
    const batchId = randomUUID()
    const order = input.items
      .map((_, index) => index)
      .sort((a, b) => (input.items[b]!.priority ?? input.priority) - (input.items[a]!.priority ?? input.priority))
    let nextIndex = 0

    async function worker(): Promise<void> {
      while (nextIndex < input.items.length) {
        const index = order[nextIndex]!
        nextIndex += 1
        const item = input.items[index]!
        try {
          const run = await services.workflows.run(item.workflowId, {
            input: item.input,
            idempotencyKey: item.idempotencyKey,
            priority: item.priority ?? input.priority,
            expectedVersion: item.expectedVersion ?? item.version,
            timeoutMs: item.timeoutMs ?? input.timeoutMs,
            triggerNodeId: item.triggerNodeId,
            confirmRisk: item.confirmRisk ?? input.confirmRisk,
            batchId,
            batchConcurrency: input.concurrency,
          })
          results[index] = { index, workflowId: item.workflowId, status: 'accepted', run }
        } catch (error) {
          const publicError =
            error instanceof StudioError
              ? errorBody(error.code, error.message, error.details).error
              : { code: 'INTERNAL_ERROR', message: 'The run could not be started' }
          results[index] = { index, workflowId: item.workflowId, status: 'failed', error: publicError }
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(input.concurrency, input.items.length) }, () => worker()))
    const accepted = results.filter((result) => result.status === 'accepted').length
    return {
      batchId,
      items: results,
      summary: { total: results.length, accepted, failed: results.length - accepted },
    }
  })

  app.get('/api/runs/:id', async (request) => {
    const { id } = parseInput(idParamsSchema, request.params)
    return services.runs.get(id)
  })

  app.get('/api/runs/:id/logs', async (request) => {
    const { id } = parseInput(idParamsSchema, request.params)
    return services.runs.logs(id, parseInput(logQuerySchema, request.query))
  })

  app.get('/api/runs/:id/nodes/:nodeRunId/screenshot', async (request, reply) => {
    const { id, nodeRunId } = parseInput(nodeRunParamsSchema, request.params)
    if (!services.runs.screenshot)
      throw unavailable('Browser screenshots', 'no confined browser artifact reader is configured')
    const { step } = parseInput(
      z.object({ step: z.coerce.number().int().positive().max(5001).optional() }),
      request.query,
    )
    const screenshot = await services.runs.screenshot(id, nodeRunId, step)
    return reply
      .headers({
        'content-type': screenshot.contentType,
        'content-length': screenshot.data.byteLength,
        'cache-control': 'private, no-store',
        'content-disposition': 'inline',
        'x-content-type-options': 'nosniff',
      })
      .send(screenshot.data)
  })

  app.post('/api/runs/:id/retry-from', async (request, reply) => {
    const { id } = parseInput(idParamsSchema, request.params)
    const { nodeId } = parseInput(retryFromSchema, request.body)
    if (!services.runs.retryFrom) throw unavailable('Failed-node retry')
    return reply.code(202).send(await services.runs.retryFrom(id, nodeId))
  })

  for (const action of ['cancel', 'pause', 'resume', 'retry'] as const) {
    app.post(`/api/runs/:id/${action}`, async (request, reply) => {
      const { id } = parseInput(idParamsSchema, request.params)
      const run = await services.runs[action](id)
      return reply.code(action === 'retry' ? 202 : 200).send(run)
    })
  }

  app.get('/api/credentials', async () => {
    const credentials = await services.credentials.list()
    return credentials.map(credentialMetadata)
  })

  app.post('/api/credentials', async (request, reply) => {
    const input = parseInput(createCredentialInputSchema, request.body)
    const credential = await services.credentials.create(input)
    return reply.code(201).send(credentialMetadata(credential))
  })

  app.get('/api/credentials/:id/references', async (request) => {
    if (!services.credentials.references) throw unavailable('Credential usage')
    return services.credentials.references(parseInput(idParamsSchema, request.params).id)
  })
  app.delete('/api/credentials/:id', async (request, reply) => {
    const { id } = parseInput(idParamsSchema, request.params)
    await services.credentials.delete(id)
    return reply.code(204).send()
  })

  async function dshList(
    kind: 'listModels' | 'listSkills' | 'listAgents',
    parentId?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const adapter = services.dsh
    if (!adapter) throw unavailable('DSH', 'no DSH adapter is configured')
    try {
      return kind === 'listSkills' ? await adapter.listSkills(parentId, signal) : await adapter[kind]()
    } catch (error) {
      if (error instanceof StudioError) throw error
      throw unavailable('DSH')
    }
  }

  app.get('/api/dsh/models', async () => dshList('listModels'))
  app.get('/api/dsh/skills', async (request, reply) => {
    const { parentId } = request.query as { parentId?: unknown }
    if (parentId !== undefined && (typeof parentId !== 'string' || parentId.length > 256))
      throw new StudioError(400, 'INVALID_PARENT', '无效的父会话标识。')
    return dshList('listSkills', parentId, responseSignal(reply))
  })
  app.get('/api/dsh/agents', async () => dshList('listAgents'))
  async function browserResult<T>(operation: () => T | Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      if (error instanceof StudioError) throw error
      if (error instanceof Error && 'code' in error && error.code === 'DESKTOP_DISCONNECTED')
        throw new StudioError(409, error.code, '内置浏览器已断开，请在桌面工作台重新启动。')
      if (error instanceof Error && error.name === 'RecordingInputError')
        throw new StudioError(400, 'INVALID_RECORDING_INPUT', error.message)
      if (
        error instanceof Error &&
        'results' in error &&
        Array.isArray(error.results) &&
        'replayId' in error &&
        (!('code' in error) || error.code !== 'REPLAY_SECRET_REQUIRED')
      ) {
        throw new StudioError(
          400,
          'REPLAY_STEP_FAILED',
          '回放在第 ' + (error.results.length + 1) + ' 步停止。' +
            (browserProblem('code' in error ? error.code : undefined) ?? '请检查定位器和页面状态。'),
        )
      }
      if (error instanceof Error && error.name === 'BrowserSidecarError') {
        const code = String((error as Error & { code?: string }).code ?? 'BROWSER_ERROR')
        if (code === 'REPLAY_SECRET_REQUIRED') throw new StudioError(400, code, '请补全敏感输入值后回放。')
        if (code === 'INVALID_SENSITIVE_OPERATION')
          throw new StudioError(400, code, '仅填写输入框（fill）和逐字输入（type）支持敏感值，请检查脚本步骤。')
        if (code === 'BROWSER_SESSION_NOT_FOUND') throw new StudioError(404, code, '录制会话已关闭。')
        if (code === 'INVALID_CDP_ENDPOINT')
          throw new StudioError(400, code, '请使用本机 CDP 地址，例如 http://127.0.0.1:9222。')
        if (code === 'CDP_UNAVAILABLE')
          throw new StudioError(
            503,
            code,
            '无法连接本机浏览器。请用独立用户目录开启远程调试，核对 CDP 端口，或切换到「独立浏览器」。',
          )
        if (code === 'BROWSER_NOT_INSTALLED')
          throw new StudioError(
            503,
            code,
            '未找到浏览器。请安装 Edge、Chrome 或运行 npx playwright@1.66.1 install chromium。',
          )
        if (code === 'BROWSER_LAUNCH_FAILED')
          throw new StudioError(503, code, '无法启动浏览器，请检查桌面环境、浏览器权限和系统策略。')
        if (code === 'BROWSER_UNAVAILABLE')
          throw new StudioError(503, code, '无法加载 Playwright，请检查工作台插件依赖是否安装完整。')
        if (code.startsWith('INVALID_') || code === 'BROWSER_URL_BLOCKED')
          throw new StudioError(400, code, '浏览器输入无效，请检查网址、定位器和步骤。')
      }
      throw unavailable('Browser recorder')
    }
  }

  app.get('/api/dsh/browser/status', async () => {
    if (!services.browser) throw unavailable('Browser recorder', 'no browser adapter is configured')
    return browserResult(() => services.browser!.status())
  })

  function browserMethod<K extends 'start' | 'stop' | 'steps' | 'generate' | 'replay'>(
    name: K,
  ): NonNullable<BrowserServices[K]> {
    const adapter = services.browser
    const method = adapter?.[name]
    if (!adapter || !method) throw unavailable('Browser recorder', `${name} is not supported`)
    return method.bind(adapter) as NonNullable<BrowserServices[K]>
  }

  function scripts() {
    if (!services.browserScripts) throw unavailable('Browser script library')
    return services.browserScripts
  }
  app.get('/api/browser/scripts', async () => scripts().listBrowserScripts())
  app.get('/api/browser/scripts/:id', async (request) => {
    const { id } = parseInput(idParamsSchema, request.params)
    const { version } = parseInput(
      z.object({ version: z.coerce.number().int().positive().optional() }),
      request.query,
    )
    const saved = scripts().getBrowserScript(id, version)
    if (!saved) throw new StudioError(404, 'SCRIPT_NOT_FOUND', '未找到该脚本版本。')
    return saved
  })

  // Always recompile from the same validated recorder format used by preview.
  // The client cannot supply executable commands, arbitrary code or a CDP endpoint.
  const scriptInput = z.strictObject({ recording: browserGenerateSchema.shape.recording.unwrap() })
  async function saveScript(raw: unknown, target?: { id: string; expectedVersion: number }) {
    const { recording } = parseInput(scriptInput, raw)
    recording.name = recording.name.trim()
    if (!recording.name || recording.name.length > 160)
      throw new StudioError(400, 'SCRIPT_NAME', '请输入不超过 160 个字符的脚本名称。')
    if (new Set(recording.steps.map((step) => step.id)).size !== recording.steps.length)
      throw new StudioError(400, 'DUPLICATE_STEP', '脚本步骤 ID 不能重复。')
    const generated = (await browserResult(() => browserMethod('generate')({ recording }))) as {
      recording: BrowserRecording
      commands: BrowserCommand[]
    }
    if (!Array.isArray(generated?.commands) || !generated.recording)
      throw invalidAdapterResponse('Browser recorder')
    if (!generated.commands.length) throw new StudioError(400, 'EMPTY_SCRIPT', '请至少保留一个操作。')
    for (const command of generated.commands) {
      if (
        ['click', 'double-click', 'fill', 'type', 'check', 'select', 'upload-file'].includes(command.operation) &&
        !command.locator
      )
        throw new StudioError(400, 'LOCATOR_REQUIRED', '请为目标元素设置定位器。')
    }
    try {
      return scripts().saveBrowserScript(generated.recording, generated.commands, target)
    } catch (error) {
      if (error instanceof WorkflowError && ['SCRIPT_CONFLICT', 'SCRIPT_NOT_FOUND'].includes(error.code))
        throw new StudioError(error.code === 'SCRIPT_CONFLICT' ? 409 : 404, error.code, error.message)
      throw error
    }
  }
  app.post('/api/browser/scripts', async (request, reply) => {
    const result = await saveScript(request.body)
    return reply.code(201).send(result)
  })
  app.patch('/api/browser/scripts/:id', async (request) => {
    const { id } = parseInput(idParamsSchema, request.params)
    const { recording, expectedVersion } = parseInput(
      scriptInput.extend({ expectedVersion: z.number().int().positive() }),
      request.body,
    )
    return saveScript({ recording }, { id, expectedVersion })
  })

  app.post('/api/browser/recorder/start', async (request) => {
    const input = parseInput(browserStartSchema, request.body ?? {})
    return browserResult(() => browserMethod('start')(input))
  })

  app.post('/api/browser/recorder/stop', async (request) => {
    const input = parseInput(browserSessionSchema, request.body)
    return browserResult(() => browserMethod('stop')(input))
  })

  app.get('/api/browser/recorder/steps', async (request) => {
    const input = parseInput(browserStepsQuerySchema, request.query)
    return browserResult(() => browserMethod('steps')(input))
  })

  app.post('/api/browser/recorder/generate', async (request) => {
    const input = parseInput(browserGenerateSchema, request.body)
    return browserResult(() => browserMethod('generate')(input))
  })

  app.post('/api/browser/recorder/replay', async (request, reply) => {
    const input = parseInput(browserReplaySchema, request.body)
    if (input.desktopTicket && !localSettings(request))
      throw new StudioError(403, 'LOCAL_ONLY', '内置浏览器仅支持本机桌面工作台。')
    const result = await browserResult(() => browserMethod('replay')(input))
    return reply.code(202).send(result)
  })

  app.post('/api/triggers/webhook/:workflowId', async (request, reply) => {
    if (!services.triggers) throw unavailable('Workflow triggers')
    const { workflowId } = parseInput(webhookParamsSchema, request.params)
    const header = request.headers['idempotency-key']
    if (header !== undefined && (typeof header !== 'string' || header.length > 200))
      throw new StudioError(
        400,
        'INVALID_IDEMPOTENCY_KEY',
        'Idempotency-Key must be a string of at most 200 characters',
      )
    const run = await services.triggers.webhook(
      workflowId,
      {
        body: request.body,
        query: request.query,
        method: request.method,
        headers: { 'content-type': request.headers['content-type'], 'user-agent': request.headers['user-agent'] },
      },
      header,
      typeof request.headers['x-workflow-trigger'] === 'string'
        ? request.headers['x-workflow-trigger']
        : undefined,
    )
    return reply.code(202).send(run)
  })

  app.post('/api/triggers/event', async (request, reply) => {
    if (!services.triggers) throw unavailable('Workflow triggers')
    const { name, payload } = parseInput(eventTriggerInputSchema, request.body)
    return reply.code(202).send({ started: await services.triggers.emitEvent(name, payload) })
  })

  app.post('/api/runs/:id/approve', async (request) => {
    if (!services.triggers) throw unavailable('Human approval')
    const { id } = parseInput(idParamsSchema, request.params)
    const { nodeId, approved, comment } = parseInput(approvalInputSchema, request.body)
    return services.triggers.approve(id, nodeId, approved, comment)
  })

  app.post('/api/runs/:id/signal', async (request) => {
    if (!services.triggers) throw unavailable('External workflow signals')
    const { id } = parseInput(idParamsSchema, request.params)
    const { key, value } = parseInput(signalInputSchema, request.body)
    return services.triggers.signal(id, key, value)
  })

  for (const action of ['cancel', 'retry'] as const) {
    app.post(`/api/runs/batch-${action}`, async (request) => {
      const { ids } = parseInput(batchRunActionSchema, request.body)
      const items = await Promise.all(
        ids.map(async (id) => {
          try {
            return { id, status: 'succeeded', run: await services.runs[action](id) }
          } catch (error) {
            return {
              id,
              status: 'failed',
              error:
                error instanceof StudioError
                  ? { code: error.code, message: error.message }
                  : { code: 'INTERNAL_ERROR', message: 'Run action failed' },
            }
          }
        }),
      )
      return {
        items,
        summary: {
          total: items.length,
          succeeded: items.filter((item) => item.status === 'succeeded').length,
          failed: items.filter((item) => item.status === 'failed').length,
        },
      }
    })
  }

  app.get('/api/schedules', async () => services.schedules.list())

  const previewSchedule = scheduleCreateInputSchema
    .pick({ cron: true, timezone: true })
    .extend({
      workflowId: z.string().uuid().optional(),
      exclude: z.string().uuid().optional(),
    })
    .strict()
  app.post('/api/schedules/preview', async (request) => {
    const { cron, timezone, workflowId, exclude } = parseInput(previewSchedule, request.body)
    let after = new Date()
    const dates = Array.from({ length: 3 }, () => {
      after = nextCronDate(cron, after, timezone)
      return after.toISOString()
    })
    if (!workflowId) return { dates }
    const workflow = await services.workflows.get(workflowId)
    const rules = (await services.schedules.list())
      .filter((plan) => plan.workflowId === workflowId && plan.enabled && plan.id !== exclude)
      .map((plan) => ({ cron: plan.cron, timezone: plan.timezone }))
    if ('enabled' in workflow && workflow.enabled) {
      for (const node of workflow.definition.nodes) {
        if (node.type === 'schedule-trigger')
          rules.push({
            cron: String(node.config.cron),
            timezone: String(node.config.timezone ?? workflow.definition.settings.timezone),
          })
      }
    }
    const overlap = new Set<string>()
    for (const rule of rules) {
      const expression = CronExpressionParser.parse(rule.cron, { tz: rule.timezone })
      for (const date of dates) if (expression.includesDate(new Date(date))) overlap.add(date)
      if (overlap.size === dates.length) break
    }
    return { dates, overlap: dates.filter((date) => overlap.has(date)) }
  })

  app.post('/api/schedules', async (request, reply) => {
    const input = parseInput(scheduleCreateInputSchema, request.body)
    const schedule = await services.schedules.create(input)
    return reply.code(201).send(schedule)
  })

  app.patch('/api/schedules/:id', async (request) => {
    if (!services.schedules.update) throw unavailable('Schedule update')
    const { id } = parseInput(idParamsSchema, request.params)
    return services.schedules.update(id, parseInput(schedulePatchSchema, request.body))
  })

  app.delete('/api/schedules/:id', async (request, reply) => {
    const { id } = parseInput(idParamsSchema, request.params)
    await services.schedules.delete(id)
    return reply.code(204).send()
  })
}
