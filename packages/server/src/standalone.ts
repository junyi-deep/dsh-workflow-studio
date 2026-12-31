import { WorkspaceBindings } from './workspaces.js'
import { mkdirSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, extname, resolve, sep } from 'node:path'
import {
  codeModeSchema,
  type CodeMode,
  type CodeSettings,
  type Credential,
  type ExecutionEvent,
  type WorkflowRecord,
  type WorkflowRun,
} from '@dsh-workflow/shared'
import {
  Storage,
  WorkflowEngine,
  WorkflowError,
  createDockerSandbox,
  createNativeExecutor,
  createWasmSandbox,
  createDefaultRegistry,
  type AdapterPorts,
} from '@dsh-workflow/core'
import { createStudioServer } from './server.js'
import { StudioError, notFound } from './errors.js'
import type { BrowserServices, DshServices, StudioServerOptions, StudioServices } from './types.js'
import { ScheduleManager, checkTimerSource, checkVersion, selectEntry } from './schedules.js'
import { impact, listLogs, listRuns, listWorkflows, references, stats } from './queries.js'
import { createLibrary } from './library.js'
import { assertRunnable, checkForSave, preflight, risks, testNode } from './preflight.js'
import { TriggerManager, defaultTriggerDataDirectory } from './triggers.js'

export interface StandaloneServicesOptions {
  managedSkills?: StudioServices['managedSkills']
  database?: string
  masterKey?: string
  adapters?: AdapterPorts
  dsh?: DshServices & { available?: boolean; version?: string | null; reason?: string | null }
  browser?: BrowserServices
  /** Must match the injected BrowserAdapter's confined artifact root. */
  browserDataDirectory?: string
  recover?: boolean
}

function publicError(error: unknown): never {
  if (error instanceof StudioError) throw error
  if (error instanceof WorkflowError) {
    if (error.code.endsWith('_NOT_FOUND')) throw new StudioError(404, error.code, error.message)
    if (error.code === 'VERSION_CONFLICT' || error.code.endsWith('_NOT_WAITING'))
      throw new StudioError(409, error.code, error.message)
    if (error.code === 'MASTER_KEY_MISSING') throw new StudioError(503, error.code, error.message)
    throw new StudioError(400, error.code, error.message)
  }
  if (error instanceof Error && error.name === 'WorkflowValidationError') {
    throw new StudioError(400, 'INVALID_WORKFLOW', error.message, (error as Error & { details?: unknown }).details)
  }
  throw error
}

async function call<T>(operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    publicError(error)
  }
}

function requireWorkflow(storage: Storage, id: string): WorkflowRecord {
  const workflow = storage.getWorkflow(id)
  if (!workflow) throw notFound('Workflow', id)
  return workflow
}

function requireRun(storage: Storage, id: string): WorkflowRun {
  const run = storage.getRun(id)
  if (!run) throw notFound('Run', id)
  return run
}

function contained(base: string, candidate: string): boolean {
  return candidate === base || candidate.startsWith(`${base}${sep}`)
}

async function readRunScreenshot(run: WorkflowRun, nodeRunId: string, configuredRoot?: string, step?: number) {
  if (!configuredRoot)
    throw new StudioError(503, 'SCREENSHOTS_UNAVAILABLE', 'No confined browser artifact directory is configured')
  const node = run.nodes.find((item) => item.id === nodeRunId)
  let output: unknown
  if (node?.nodeType === 'browser-script' && step !== undefined) {
    const steps = (node.output as { steps?: unknown } | null)?.steps
    const entry = Array.isArray(steps) ? steps[step - 1] : null
    if (entry?.index === step && entry.operation === 'screenshot') output = entry.output
  } else if (node && ['browser', 'browser-screenshot'].includes(node.nodeType) && step === undefined) {
    output = node.output
  }
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    throw new StudioError(404, 'SCREENSHOT_NOT_FOUND', 'This node run has no browser screenshot')
  }
  const record = output as Record<string, unknown>
  if (record.operation !== 'screenshot' || typeof record.path !== 'string' || !record.path) {
    throw new StudioError(404, 'SCREENSHOT_NOT_FOUND', 'This node run has no browser screenshot')
  }
  const root = resolve(configuredRoot)
  const candidate = resolve(root, record.path)
  if (!contained(root, candidate))
    throw new StudioError(403, 'PATH_TRAVERSAL_BLOCKED', 'Screenshot path escapes the browser artifact directory')
  let rootReal: string
  let filename: string
  try {
    ;[rootReal, filename] = await Promise.all([realpath(root), realpath(candidate)])
  } catch {
    throw new StudioError(404, 'SCREENSHOT_NOT_FOUND', 'Browser screenshot file was not found')
  }
  if (!contained(rootReal, filename))
    throw new StudioError(
      403,
      'PATH_TRAVERSAL_BLOCKED',
      'Screenshot path traverses a symlink outside the browser artifact directory',
    )
  const extension = extname(filename).toLowerCase()
  if (!['.png', '.jpg', '.jpeg', '.webp'].includes(extension))
    throw new StudioError(415, 'SCREENSHOT_NOT_IMAGE', 'Only PNG, JPEG and WebP screenshots can be displayed')
  const metadata = await stat(filename)
  if (!metadata.isFile())
    throw new StudioError(404, 'SCREENSHOT_NOT_FOUND', 'Browser screenshot is not a regular file')
  if (metadata.size > 20 * 1024 * 1024)
    throw new StudioError(413, 'SCREENSHOT_TOO_LARGE', 'Browser screenshot exceeds the 20 MB preview limit')
  const data = await readFile(filename)
  const png =
    data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const jpeg = data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
  const webp =
    data.length >= 12 &&
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  if (
    (extension === '.png' && !png) ||
    (['.jpg', '.jpeg'].includes(extension) && !jpeg) ||
    (extension === '.webp' && !webp)
  ) {
    throw new StudioError(415, 'SCREENSHOT_NOT_IMAGE', 'Screenshot contents do not match a supported image format')
  }
  return {
    data,
    contentType: (png ? 'image/png' : jpeg ? 'image/jpeg' : 'image/webp') as
      'image/png' | 'image/jpeg' | 'image/webp',
  }
}

/** All transport endpoints use the same durable queue and the same version checks. */
export function createStandaloneServices(options: StandaloneServicesOptions = {}) {
  const database = options.database ?? ':memory:'
  if (database !== ':memory:') mkdirSync(dirname(database), { recursive: true })
  const storage = new Storage(database, { masterKey: options.masterKey })
  const dataDirectory = defaultTriggerDataDirectory(database)
  const adapters = { ...options.adapters }
  const workspaces = new WorkspaceBindings(storage, options.dsh?.workspaces)
  adapters.workspaceParent ??= (id, workflow, signal) => workspaces.parent(id, workflow, signal)
  const override = process.env.DSH_WORKFLOW_SANDBOX
  const saved = storage.db.prepare('SELECT mode FROM workflow_code_settings WHERE singleton=1').get()
  let codeSettings: CodeSettings = adapters.code
    ? { mode: 'custom', locked: 'host' }
    : {
        mode: codeModeSchema.catch('off').parse(override || saved?.mode || 'wasm'),
        ...(override ? { locked: 'environment' as const } : {}),
      }
  function executor(mode: CodeMode) {
    switch (mode) {
      case 'native':
        return createNativeExecutor()
      case 'docker':
        return createDockerSandbox()
      case 'wasm':
        return createWasmSandbox()
      case 'off':
        return undefined
    }
  }
  if (codeSettings.mode !== 'custom') adapters.code = executor(codeSettings.mode)
  const registry = createDefaultRegistry({ adapters, dataDirectory })
  const engine = new WorkflowEngine(storage, registry, { adapters })
  const triggerManager = new TriggerManager(storage, engine, dataDirectory)
  const schedules = new ScheduleManager(storage, engine, (workflow, confirmed) => {
    assertRunnable(workflow.definition, registry, storage, confirmed, true)
  })
  const browser = adapters.browser as typeof adapters.browser & {
    closeRun?(id: string): Promise<void>
    allowEvaluate?: boolean
  }
  if (browser?.allowEvaluate === false) {
    const definition = registry.get('browser-evaluate').definition
    definition.available = false
    definition.unavailableReason = '当前浏览器未授权执行页面脚本。'
  }
  async function availability() {
    if (!options.dsh?.availability)
      return {
        models: Boolean(adapters.model),
        agents: Boolean(adapters.agent),
        skills: Boolean(adapters.skill),
        copilot: Boolean(options.dsh?.copilot),
      }
    const current = await options.dsh.availability()
    for (const [type, available, reason] of [
      ['model', current.models, '请先在 DSH 中配置模型。'],
      ['ai-decision', current.models, '请先在 DSH 中配置模型。'],
      ['agent', current.agents, '请在 DSH 打开主会话并启用子 Agent。'],
      ['skill', current.skills, '请在 DSH 启用技能和子 Agent，并打开主会话。'],
    ] as const) {
      const definition = registry.get(type).definition
      definition.available = available
      definition.unavailableReason = available ? undefined : reason
    }
    return current
  }
  const releasing = new Set<Promise<void>>()
  // Only the choice of browser survives a restart, never a socket ticket or login data.
  const desktop = options.browser?.desktop
  if (desktop)
    storage.db.exec(
      'CREATE TABLE IF NOT EXISTS studio_desktop_runs (id TEXT PRIMARY KEY REFERENCES workflow_runs(id) ON DELETE CASCADE)',
    )
  const isDesktop = (id: string) =>
    !!desktop && !!storage.db.prepare('SELECT 1 FROM studio_desktop_runs WHERE id=?').get(id)
  const rememberDesktop = (id: string) =>
    storage.db.prepare('INSERT OR IGNORE INTO studio_desktop_runs(id) VALUES (?)').run(id)
  function checkRetry(id: string) {
    if (isDesktop(id))
      throw new StudioError(409, 'DESKTOP_DISCONNECTED', '请从工作流的运行对话框重新选择 DSH 内置浏览器。')
  }
  engine.events.on('run.updated', (event: ExecutionEvent) => {
    const run = event.payload as WorkflowRun
    if (desktop && run.state === 'RUNNING' && !desktop.has(event.runId)) {
      if (run.parentRunId && desktop.has(run.parentRunId)) {
        rememberDesktop(event.runId)
        desktop.inherit(event.runId, run.parentRunId)
      } else if (isDesktop(event.runId)) desktop.inherit(event.runId)
    }
    if (browser?.closeRun && ['SUCCESS', 'FAILED', 'CANCELLED'].includes((event.payload as WorkflowRun).state)) {
      const cleanup = browser.closeRun(event.runId).finally(() => releasing.delete(cleanup))
      releasing.add(cleanup)
      void cleanup.catch(() => {
        /* Closing the whole sidecar will retry remaining sessions. */
      })
    }
  })
  const enrich = (workflow: WorkflowRecord) => ({
    ...workflow,
    enabled: triggerManager.enabled(workflow),
    risks: risks(workflow.definition, registry),
  })
  function historical(id: string, version: number) {
    const current = requireWorkflow(storage, id)
    const snapshot = storage.getWorkflowVersion(id, version)
    if (!snapshot) throw notFound('Workflow version', String(version))
    return enrich({
      ...current,
      version,
      definition: snapshot.definition,
      createdAt: snapshot.createdAt,
      updatedAt: snapshot.createdAt,
    })
  }
  function disarm(id: string, visited = new Set<string>()): void {
    if (visited.has(id)) return
    visited.add(id)
    storage.db.prepare("UPDATE workflow_triggers SET enabled=0 WHERE id=? AND kind='activation'").run(id)
    storage.db
      .prepare(
        "UPDATE workflow_schedules SET enabled=0,config_json=json_set(config_json,'$.lastError','工作流或依赖已更改，请重新确认。') WHERE workflow_id=? AND enabled=1",
      )
      .run(id)
    for (const parent of references(storage, id, 'workflow')) disarm(parent.id, visited)
  }
  function update(
    id: string,
    definition: WorkflowRecord['definition'],
    expectedVersion?: number,
    preserveAutomation = false,
  ) {
    const current = requireWorkflow(storage, id)
    checkVersion(current, expectedVersion)
    // A library bookmark is presentation metadata. It never changes executable
    // content, the pinned execution snapshot or a plan's activation status.
    if (
      current.definition.favorite !== definition.favorite &&
      JSON.stringify({ ...current.definition, favorite: definition.favorite }) === JSON.stringify(definition)
    ) {
      storage.db
        .prepare(
          "UPDATE workflows SET definition_json=json_set(definition_json,'$.favorite',json(?)) WHERE id=? AND version=?",
        )
        .run(JSON.stringify(definition.favorite), id, current.version)
      return enrich(requireWorkflow(storage, id))
    }
    checkForSave(definition, registry, storage)
    const workflow = storage.transaction(() => {
      if (!preserveAutomation) {
        const saved = engine.updateWorkflow(id, definition, expectedVersion)
        disarm(id)
        return saved
      }
      // Never silently extend a parent's authorization to a changed dependency.
      const activePlan = storage.db.prepare(
        "SELECT config_json FROM workflow_schedules WHERE workflow_id=? AND enabled=1 AND kind='cron'",
      )
      const plans = activePlan.all(id)
      const active = triggerManager.enabled(current)
      const requiresReview = () =>
        new StudioError(422, 'AUTOMATION_REVIEW', '这些修改需要重新授权。原有自动化仍在运行。')
      const visited = new Set([id])
      function hasActiveParent(child: string): boolean {
        return references(storage, child, 'workflow').some((parent) => {
          if (visited.has(parent.id)) return false
          visited.add(parent.id)
          return (
            !!activePlan.get(parent.id) ||
            triggerManager.enabled(requireWorkflow(storage, parent.id)) ||
            hasActiveParent(parent.id)
          )
        })
      }
      if (hasActiveParent(id)) throw requiresReview()
      if (active || plans.length) {
        assertRunnable(definition, registry, storage, true, true)
        const previous = current.definition
        const behavior = (value: typeof definition) =>
          JSON.stringify({
            nodes: value.nodes.map((node) => ({ ...node, position: undefined })),
            edges: value.edges,
            settings: value.settings,
          })
        if (behavior(previous) !== behavior(definition)) {
          if (
            risks(definition, registry).length ||
            risks(previous, registry).length ||
            previous.settings.workspaceId !== definition.settings.workspaceId ||
            previous.settings.sessionId !== definition.settings.sessionId ||
            [...previous.nodes, ...definition.nodes].some((n) => n.type === 'file-trigger')
          )
            throw requiresReview()
          const entries = (value: typeof definition) =>
            value.nodes.filter((n) => n.type.endsWith('-trigger')).map((n) => [n.id, n.type])
          if (active && JSON.stringify(entries(previous)) !== JSON.stringify(entries(definition)))
            throw requiresReview()
        }
        for (const row of plans) {
          const plan = JSON.parse(String(row.config_json))
          if (plan.workflowVersion !== current.version) throw requiresReview()
          const original = previous.nodes.find((node) => node.id === plan.triggerNodeId)
          const replacement = definition.nodes.find((node) => node.id === plan.triggerNodeId)
          if (
            original?.type !== replacement?.type ||
            (!original && definition.nodes.some((node) => node.type.endsWith('-trigger')))
          )
            throw requiresReview()
        }
      }
      const saved = engine.updateWorkflow(id, definition, current.version)
      if (active)
        storage.db
          .prepare(
            "UPDATE workflow_triggers SET config_json=json_set(config_json,'$.version',?) WHERE id=? AND kind='activation'",
          )
          .run(saved.version, id)
      if (plans.length)
        storage.db
          .prepare(
            "UPDATE workflow_schedules SET config_json=json_set(config_json,'$.workflowVersion',?) WHERE workflow_id=? AND enabled=1 AND kind='cron'",
          )
          .run(saved.version, id)
      return saved
    })
    void triggerManager.refresh()
    return enrich(workflow)
  }
  async function continueRun(id: string, operation: () => Promise<WorkflowRun>) {
    requireRun(storage, id)
    // The engine validates and persists the decision before awaiting the whole run.
    // Surface immediate rejection, then let the UI follow the rest over WebSocket.
    await Promise.race([operation(), new Promise<void>((resolve) => setImmediate(resolve))])
    return requireRun(storage, id)
  }

  const raw: StudioServices = {
    managedSkills: options.managedSkills,
    capabilities: async () => ({
      dsh: {
        available: options.dsh?.available ?? Boolean(options.dsh),
        version: options.dsh?.version ?? null,
        reason: options.dsh?.reason ?? (options.dsh ? null : '独立模式尚未连接 DSH 宿主。'),
      },
      ...(await availability()),
      browser: Boolean(adapters.browser),
      recorder: Boolean(options.browser),
      persistence: 'sqlite',
      sandbox: codeSettings.mode === 'wasm' || codeSettings.mode === 'docker',
      codeSettings,
      credentials: Boolean(options.masterKey),
    }),
    setCodeMode(mode, confirmNative) {
      if (codeSettings.locked)
        throw new StudioError(409, 'CODE_MODE_LOCKED', '代码执行模式已由宿主或环境变量指定。')
      if (mode === 'native' && !confirmNative)
        throw new StudioError(
          409,
          'NATIVE_CONFIRMATION_REQUIRED',
          '请确认所有代码节点都可使用当前用户的本机权限。',
        )
      const next = executor(mode)
      storage.db.prepare('INSERT OR REPLACE INTO workflow_code_settings(singleton, mode) VALUES (1, ?)').run(mode)
      adapters.code = next
      for (const language of ['javascript', 'typescript', 'python']) {
        const definition = registry.get('code-' + language).definition
        definition.available = !!next
        definition.unavailableReason = next ? undefined : '代码节点已关闭'
      }
      codeSettings = { mode }
      return codeSettings
    },
    stats: (timezone) => stats(storage, timezone),
    nodes: async () => {
      await availability()
      return registry.list()
    },
    testNode: (node, input, confirmRisk, variables) =>
      testNode(node, input, confirmRisk, registry, storage, dataDirectory, variables),
    preflight: (definition) => preflight(definition, registry, storage),
    workflows: {
      // The mention menu needs identifiers and labels, never raw configurations.
      outlines: () =>
        storage.db
          .prepare(
            `
        SELECT id, version, name, (SELECT json_group_array(json_object(
          'id', json_extract(n.value, '$.id'), 'type', json_extract(n.value, '$.type'), 'name', json_extract(n.value, '$.name')
        )) FROM json_each(w.definition_json, '$.nodes') n) AS nodes
        FROM workflows w ORDER BY updated_at DESC, rowid DESC
      `,
          )
          .all()
          .map((row) => ({
            id: String(row.id),
            version: Number(row.version),
            name: String(row.name),
            nodes: JSON.parse(String(row.nodes)),
          })),
      list: (query) => listWorkflows(storage, query, (id) => enrich(requireWorkflow(storage, id))),
      get: (id) => enrich(requireWorkflow(storage, id)),
      create: async (definition, draftSessionKey) => {
        checkForSave(definition, registry, storage)
        // Activation is deliberately separate. Importing or autosaving never arms a trigger.
        const record = engine.saveWorkflow(definition)
        // The workflow is already durable. Retry host failures on opening the
        // panel rather than making clients retry a successful POST.
        if (options.dsh?.workspaces?.available()) {
          try {
            await workspaces.designer(record.id, definition, draftSessionKey)
          } catch {
            return { ...enrich(record), sessionPending: true }
          }
        }
        return enrich(record)
      },
      update,
      activate: async (id, version, enabled, confirmed) => {
        const workflow = requireWorkflow(storage, id)
        checkVersion(workflow, version)
        if (enabled) {
          assertRunnable(workflow.definition, registry, storage, confirmed === true, true)
          for (const plan of schedules.list()) {
            if (plan.enabled && plan.workflowId === id) checkTimerSource(workflow, plan.triggerNodeId)
          }
        }
        await triggerManager.activate(workflow, enabled)
        return enrich(workflow)
      },
      impact: (id) => impact(storage, id),
      delete: (id, settings) => {
        checkVersion(requireWorkflow(storage, id), settings?.expectedVersion)
        const usage = impact(storage, id)
        if (settings?.unused && (usage.runs || usage.schedules || usage.versions > 1)) {
          throw new StudioError(409, 'WORKFLOW_IN_USE', '工作流已有修改、执行或计划，无法直接撤销。', usage)
        }
        if (usage.references.length)
          throw new StudioError(409, 'WORKFLOW_IN_USE', '该工作流仍被其他工作流引用。', usage)
        if (
          storage.db
            .prepare(
              "SELECT 1 FROM workflow_runs WHERE workflow_id=? AND state NOT IN ('SUCCESS','FAILED','CANCELLED')",
            )
            .get(id)
        ) {
          throw new StudioError(409, 'ACTIVE_RUNS', '请先取消该工作流的活动任务。')
        }
        storage.db.exec('BEGIN IMMEDIATE')
        try {
          storage.db.prepare('DELETE FROM workflow_runs WHERE workflow_id = ?').run(id)
          storage.db.prepare('DELETE FROM workflows WHERE id = ?').run(id)
          storage.db.exec('COMMIT')
        } catch (error) {
          storage.db.exec('ROLLBACK')
          throw error
        }
        void triggerManager.refresh()
      },
      version: historical,
      validate: (id) => preflight(requireWorkflow(storage, id).definition, registry, storage),
      run: (id, input) => {
        const workflow = requireWorkflow(storage, id)
        checkVersion(workflow, input.expectedVersion ?? input.version)
        const ticket = input.desktopTicket
        if (ticket && (!desktop?.available(ticket) || input.idempotencyKey))
          throw new StudioError(409, 'DESKTOP_DISCONNECTED', '请在 DSH 桌面工作台重新启动内置浏览器。')
        assertRunnable(workflow.definition, registry, storage, !!input.confirmRisk, !!ticket)
        return engine.startRun(
          id,
          input.input ?? null,
          {
            version: workflow.version,
            triggerNodeId: selectEntry(workflow, input.triggerNodeId),
            idempotencyKey: input.idempotencyKey,
            priority: input.priority,
            timeoutMs: input.timeoutMs,
            batchId: input.batchId,
            batchConcurrency: input.batchConcurrency,
          },
          ticket && desktop
            ? (runId) => {
                desktop.bind(ticket, runId)
                rememberDesktop(runId)
              }
            : undefined,
        )
      },
    },
    runs: {
      list: (query) => listRuns(storage, query),
      get: (id) => requireRun(storage, id),
      logs: (id, query) => listLogs(storage, id, query),
      screenshot: (id, nodeRunId, step) =>
        readRunScreenshot(requireRun(storage, id), nodeRunId, options.browserDataDirectory, step),
      cancel: (id) => {
        requireRun(storage, id)
        return engine.cancel(id)
      },
      pause: (id) => {
        requireRun(storage, id)
        return engine.pause(id)
      },
      resume: (id) => {
        if (requireRun(storage, id).state !== 'PAUSED')
          throw new StudioError(409, 'RUN_NOT_PAUSED', '只有暂停的执行才能恢复。')
        return continueRun(id, () => engine.resumeRun(id))
      },
      retry: (id) => {
        const previous = requireRun(storage, id)
        checkRetry(id)
        if (!['FAILED', 'CANCELLED'].includes(previous.state))
          throw new StudioError(409, 'RUN_NOT_RETRYABLE', '只有失败或取消的执行才能重试。')
        return engine.startRun(previous.workflowId, storage.getExecutionValue('workflow_runs', id, 'input'), {
          version: previous.workflowVersion,
          priority: previous.priority,
          triggerNodeId: previous.triggerNodeId,
          timeoutMs: previous.timeoutMs,
          batchId: previous.batchId,
          batchConcurrency: previous.batchConcurrency,
        })
      },
      retryFrom: (id, nodeId) => {
        requireRun(storage, id)
        checkRetry(id)
        return engine.retryFrom(id, nodeId)
      },
    },
    credentials: {
      list: () => storage.listCredentials(),
      create: (input): Credential => storage.saveCredential(input),
      references: (id) => {
        if (!storage.getCredential(id)) throw notFound('Credential', id)
        return references(storage, id, 'credential')
      },
      delete: (id) => {
        if (!storage.getCredential(id)) throw notFound('Credential', id)
        const used = references(storage, id, 'credential')
        if (used.length)
          throw new StudioError(409, 'CREDENTIAL_IN_USE', '凭据仍被工作流引用，请先移除引用。', {
            references: used,
          })
        storage.db.prepare('DELETE FROM credentials WHERE id = ?').run(id)
      },
    },
    schedules: {
      list: () => schedules.list(),
      create: (input) => schedules.save(input),
      update: (id, patch) => schedules.update(id, patch),
      delete: (id) => schedules.delete(id),
    },
    workspaces,
    dsh: options.dsh,
    browser: options.browser,
    browserScripts: storage,
    library: createLibrary(storage, registry),
    triggers: {
      webhook: (workflowId, payload, key, nodeId) => triggerManager.webhook(workflowId, payload, key, nodeId),
      emitEvent: (name, payload) => triggerManager.emitEvent(name, payload),
      approve: (id, nodeId, approved, comment) =>
        continueRun(id, () => engine.approve(id, nodeId, approved, comment)),
      signal: (id, key, value) => continueRun(id, () => engine.signal(id, key, value)),
    },
    events: {
      subscribe: (listener) => {
        engine.events.on('event', listener)
        return () => {
          engine.events.off('event', listener)
        }
      },
    },
    close: async () => {
      await options.managedSkills?.close()
      await options.dsh?.automation?.close()
      triggerManager.close()
      schedules.close()
      engine.dispose()
      await Promise.allSettled(releasing)
      storage.close()
    },
  }
  for (const key of ['capabilities', 'stats', 'nodes', 'testNode', 'preflight'] as const) {
    const method = raw[key] as (...args: unknown[]) => unknown
    ;(raw as unknown as Record<string, unknown>)[key] = (...args: unknown[]) => call(() => method(...args))
  }
  for (const group of ['workflows', 'runs', 'credentials', 'schedules', 'triggers'] as const) {
    for (const [key, method] of Object.entries(raw[group]!)) {
      ;(raw[group] as unknown as Record<string, unknown>)[key] = (...args: unknown[]) =>
        call(() => (method as (...values: unknown[]) => unknown)(...args))
    }
  }
  options.managedSkills?.attach(raw)
  if (options.recover !== false)
    void engine
      .recoverRuns()
      .catch((error) =>
        console.error('Workflow recovery failed', error instanceof WorkflowError ? error.code : 'INTERNAL_ERROR'),
      )
  void triggerManager.refresh()
  return { services: raw, storage, registry, engine, triggerManager, schedules }
}

export async function startStandalone(options: StandaloneServicesOptions & StudioServerOptions = {}) {
  const { services, engine, triggerManager } = createStandaloneServices(options)
  const app = createStudioServer(services, options)
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 8787
  await app.listen({ host, port })
  return { app, services, engine, triggerManager }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const port = Number(process.env.PORT ?? 8787)
  const host = process.env.HOST ?? '127.0.0.1'
  const database = resolve(process.env.DSH_WORKFLOW_DATA ?? resolve(process.cwd(), '.data'), 'workflow.sqlite')
  const browserModule = '../../../dsh/browser.js'
  const { createPlaywrightBrowserServices } = await import(browserModule)
  const browser = createPlaywrightBrowserServices({
    dataDirectory: resolve(database, '..', 'browser-artifacts'),
    headless: process.env.DSH_WORKFLOW_BROWSER_HEADLESS === 'true',
    recorderHeadless: process.env.DSH_WORKFLOW_RECORDER_HEADLESS === 'true',
  })
  const { app } = await startStandalone({
    host,
    port,
    database,
    logger: process.env.LOG_LEVEL === 'debug',
    masterKey: process.env.DSH_WORKFLOW_MASTER_KEY,
    adapters: { browser: browser.adapter },
    browser: browser.services,
    browserDataDirectory: resolve(database, '..', 'browser-artifacts'),
    allowRemote: process.env.DSH_WORKFLOW_ALLOW_REMOTE === 'true',
    authToken: process.env.DSH_WORKFLOW_AUTH_TOKEN,
  })
  const shutdown = async () => {
    await app.close()
    await browser.close()
    process.exit(0)
  }
  process.on('SIGINT', () => {
    void shutdown()
  })
  process.on('SIGTERM', () => {
    void shutdown()
  })
  console.log(`DSH Workflow API listening on http://${host}:${port}/api`)
}
