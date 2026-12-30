import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type {
  ExecutionEvent,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkflowRecord,
  WorkflowRun,
} from '@dsh-workflow/shared'
import type { AdapterPorts } from './adapters.js'
import { evaluateExpression, renderTemplate } from './expression.js'
import { initialValues, mappedValue, updatedEnvironment } from './bindings.js'
import { CancellationError, NodeWaitError, TimeoutError, WorkflowError } from './errors.js'
import { createDefaultRegistry } from './nodes.js'
import type { Registry } from './registry.js'
import type { Storage, StoredNodeRun } from './storage.js'
import {
  normalizeNodeType,
  type EngineOptions,
  type NodeContext,
  type NodeExecutionResult,
  type RunOptions,
} from './types.js'
import { assertValidWorkflow, matchesPortType } from './validation.js'

interface Token {
  from: string
  sourceOutput: unknown
  edgeId: string
  sourceId: string
  activationKey: string
  iteration: number
  value: unknown
  active: boolean
}
interface Task {
  nodeId: string
  activationKey: string
  iteration: number
  sequence: number
}
interface ActiveRun {
  environment: Record<string, unknown>
  originalInput?: unknown
  id: string
  workflowId: string
  definition: WorkflowDefinition
  depth: number
  batchId?: string
  triggerNodeId?: string
  parentRunId: string | null
  controller: AbortController
  state: 'RUNNING' | 'PAUSED' | 'WAITING' | 'CANCELLED' | 'FAILED'
  queue: Task[]
  receipts: Map<string, Map<string, Token>>
  scheduled: Set<string>
  running: number
  sequence: number
  promise: Promise<WorkflowRun>
  resolve: (run: WorkflowRun) => void
  timer?: NodeJS.Timeout
}

const terminalNodeStates = new Set(['SUCCESS', 'FAILED', 'SKIPPED', 'CANCELLED', 'WAITING'])
const taskKey = (nodeId: string, activationKey: string) => `${nodeId}\u0000${activationKey}`
const isBackEdge = (edge: WorkflowEdge) => edge.targetHandle === 'next'
const isStopped = (active: ActiveRun) => active.controller.signal.aborted
const isLoop = (node: WorkflowNode) => ['loop', 'for', 'while'].includes(normalizeNodeType(node.type))
const terminalStates = new Set(['SUCCESS', 'FAILED', 'CANCELLED'])
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const parentScope = (key: string) => key.substring(0, key.lastIndexOf('/')) || '0'
const iterationOf = (key: string) => Number(key.split(':').at(-1))
const now = () => new Date().toISOString()
const sleepSyncCheck = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new CancellationError())
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aborted)
      resolve()
    }, ms)
    function aborted() {
      clearTimeout(timer)
      reject(new CancellationError())
    }
    signal.addEventListener('abort', aborted, { once: true })
  })

export class WorkflowEngine {
  readonly events = new EventEmitter()
  private readonly activeRuns = new Map<string, ActiveRun>()
  private readonly maxBatchConcurrency: number
  private readonly pending = new Map<
    string,
    { run: WorkflowRun; promise: Promise<WorkflowRun>; resolve: (run: WorkflowRun) => void }
  >()
  private readonly childKeys = new WeakMap<AbortSignal, string>()
  private draining = false
  private disposed = false
  private readonly adapters: AdapterPorts
  readonly registry: Registry

  constructor(
    readonly storage: Storage,
    registry?: Registry,
    readonly options: EngineOptions = {},
  ) {
    this.registry =
      registry ??
      createDefaultRegistry({
        adapters: options.adapters,
        dataDirectory: options.dataDirectory,
        http: options.http,
      })
    this.maxBatchConcurrency = Math.max(1, Math.min(20, options.maxBatchConcurrency ?? 4))
    this.adapters = { ...(options.adapters ?? this.registry.adapters) }
    this.adapters.subworkflow = async (workflowId, input, depth, parentRunId, signal) => {
      const child = this.storage.createRun(workflowId, input, {
        parentRunId,
        depth,
        idempotencyKey: this.childKeys.get(signal),
      })
      if (signal.aborted) return this.cancel(child.id)
      // A dependent child must not compete with its parent for a queue slot.
      const promise = this.executeRun(child.id)
      const abort = () => {
        if (!this.disposed) void this.cancel(child.id)
      }
      signal.addEventListener('abort', abort, { once: true })
      try {
        const result = await promise
        return { ...result, output: this.storage.getExecutionValue('workflow_runs', child.id, 'output') }
      } finally {
        signal.removeEventListener('abort', abort)
      }
    }
  }

  saveWorkflow(definition: WorkflowDefinition, id?: string): WorkflowRecord {
    assertValidWorkflow(definition, this.registry)
    return this.storage.createWorkflow(definition, id)
  }

  updateWorkflow(id: string, definition: WorkflowDefinition, expectedVersion?: number): WorkflowRecord {
    assertValidWorkflow(definition, this.registry)
    return this.storage.updateWorkflow(id, definition, expectedVersion)
  }

  async runWorkflow(workflowId: string, input: unknown = null, options: RunOptions = {}): Promise<WorkflowRun> {
    return this.waitForRun(this.startRun(workflowId, input, options).id)
  }

  startRun(workflowId: string, input: unknown = null, options: RunOptions = {}, beforeSchedule?: (id: string) => void): WorkflowRun {
    const run = this.storage.createRun(workflowId, input, options)
    if (run.state === 'QUEUED') beforeSchedule?.(run.id)
    if (run.state === 'QUEUED') this.schedule(run)
    return run
  }

  private schedule(run: WorkflowRun, defer = false): Promise<WorkflowRun> {
    const existing = this.activeRuns.get(run.id) ?? this.pending.get(run.id)
    if (existing) return existing.promise
    let resolve!: (run: WorkflowRun) => void
    const promise = new Promise<WorkflowRun>((done) => {
      resolve = done
    })
    this.pending.set(run.id, { run, promise, resolve })
    if (!defer) this.drain()
    return promise
  }

  private drain(): void {
    if (this.draining || this.disposed) return
    this.draining = true
    try {
      const sorted = [...this.pending.values()].sort(
        (a, b) =>
          Number(!!b.run.startedAt) - Number(!!a.run.startedAt) ||
          b.run.priority - a.run.priority ||
          a.run.createdAt.localeCompare(b.run.createdAt),
      )
      for (const entry of sorted) {
        const { run } = entry
        if (run.state === 'PAUSED') continue
        const active = [...this.activeRuns.values()].filter((item) => item.depth === 0)
        const siblings = active.filter((item) => item.batchId === run.batchId)
        if (
          !run.parentRunId &&
          (active.length >= 20 || siblings.length >= (run.batchConcurrency ?? this.maxBatchConcurrency))
        )
          continue
        this.pending.delete(run.id)
        void this.executeRun(run.id).then(entry.resolve)
      }
    } finally {
      this.draining = false
    }
  }

  /** Stop local work without cancelling durable jobs, so a new process can resume them. */
  dispose(): void {
    this.disposed = true
    for (const active of this.activeRuns.values()) {
      if (active.timer) clearTimeout(active.timer)
      active.controller.abort()
      active.resolve(this.requireRun(active.id))
    }
    for (const entry of this.pending.values()) entry.resolve(this.requireRun(entry.run.id))
    this.pending.clear()
    this.activeRuns.clear()
  }

  retryFrom(runId: string, nodeId: string): WorkflowRun {
    const previous = this.requireRun(runId)
    if (previous.state !== 'FAILED')
      throw new WorkflowError('Only a failed run can be resumed from a failed node', 'RUN_NOT_RESUMABLE')
    const failed = this.storage
      .listNodeRuns(runId)
      .filter((node) => node.nodeId === nodeId && node.state === 'FAILED')
      .at(-1)
    if (!failed)
      throw new WorkflowError(`Node ${nodeId} has no failed execution in run ${runId}`, 'FAILED_NODE_NOT_FOUND')
    const version = this.storage.getWorkflowVersion(previous.workflowId, previous.workflowVersion)
    if (!version) throw new WorkflowError('Pinned workflow version is missing', 'VERSION_NOT_FOUND')
    if (!version.definition.nodes.some((node) => node.id === nodeId))
      throw new WorkflowError(`Node ${nodeId} is absent from the pinned workflow`, 'NODE_NOT_FOUND')

    // Nodes outside the invalidated subtree include successful parallel
    // siblings. Replaying those would repeat already-committed side effects.
    const downstream = new Set([nodeId])
    for (const id of downstream) {
      for (const edge of version.definition.edges) if (edge.source === id) downstream.add(edge.target)
    }
    const originalInput = this.storage.getExecutionValue('workflow_runs', runId, 'input')
    const resumed = this.storage.createRun(previous.workflowId, originalInput, {
      version: previous.workflowVersion,
      parentRunId: previous.parentRunId ?? undefined,
      priority: previous.priority,
      triggerNodeId: previous.triggerNodeId,
      timeoutMs: previous.timeoutMs,
    })
    let afterFailure = false
    try {
      for (const node of this.storage.listNodeRuns(runId)) {
        if (node.id === failed.id) afterFailure = true
        if (afterFailure && downstream.has(node.nodeId)) continue
        if (
          node.state === 'SUCCESS' ||
          node.state === 'SKIPPED' ||
          (node.state === 'FAILED' && node.branches.length)
        ) {
          this.storage.cloneNodeRunForRetry(runId, resumed.id, node.id)
        }
      }
    } catch (error) {
      this.storage.updateRun(resumed.id, { state: 'FAILED', error: messageOf(error), finishedAt: now() })
      throw error
    }
    this.log(
      resumed.id,
      'info',
      `Resume from failed node ${nodeId}; reused completed branches from run ${runId}`,
      { sourceRunId: runId, sourceNodeRunId: failed.id, nodeId },
    )
    this.schedule(resumed)
    return resumed
  }

  async resumeRun(runId: string): Promise<WorkflowRun> {
    const run = this.requireRun(runId)
    if (terminalStates.has(run.state) || run.state === 'WAITING') return run
    const active = this.activeRuns.get(runId)
    if (active) {
      if (active.state === 'PAUSED') {
        active.state = 'RUNNING'
        this.storage.updateRun(runId, { state: 'RUNNING' })
        this.emit('run.updated', runId, this.storage.getRun(runId))
        this.pump(active)
      }
      return active.promise
    }
    if (run.state === 'PAUSED') {
      this.storage.updateRun(runId, { state: 'QUEUED' })
      run.state = 'QUEUED'
      const pending = this.pending.get(runId)
      if (pending) pending.run = run
      this.drain()
    }
    return this.schedule(run)
  }

  async recoverRuns(): Promise<WorkflowRun[]> {
    const runs = this.storage.listRuns(['QUEUED', 'RUNNING', 'WAITING'])
    const results = runs.map((run) => {
      const promise = this.schedule(run, true)
      // Waiting for an external action must not block service startup.
      return run.state === 'WAITING' ? run : promise
    })
    this.drain()
    return Promise.all(results)
  }

  pause(runId: string): WorkflowRun {
    const active = this.activeRuns.get(runId)
    const run = this.requireRun(runId)
    if (!active) {
      if (['RUNNING', 'QUEUED', 'WAITING'].includes(run.state)) {
        this.storage.updateRun(runId, { state: 'PAUSED' })
        const pending = this.pending.get(runId)
        if (pending) pending.run.state = 'PAUSED'
        this.emit('run.updated', runId, this.storage.getRun(runId))
      }
      return this.requireRun(runId)
    }
    if (active.state === 'RUNNING' || active.state === 'WAITING') active.state = 'PAUSED'
    this.storage.updateRun(runId, { state: 'PAUSED' })
    this.emit('run.updated', runId, this.storage.getRun(runId))
    return this.requireRun(runId)
  }

  async cancel(runId: string): Promise<WorkflowRun> {
    const active = this.activeRuns.get(runId)
    if (active) {
      this.finishRun(active, 'CANCELLED', null, 'Execution was cancelled')
    } else if (!terminalStates.has(this.requireRun(runId).state)) {
      this.cancelUnfinished(runId)
      this.storage.updateRun(runId, { state: 'CANCELLED', error: 'Execution was cancelled', finishedAt: now() })
      const run = this.requireRun(runId)
      this.pending.get(runId)?.resolve(run)
      this.pending.delete(runId)
      this.emit('run.updated', runId, run)
      this.drain()
    }
    return this.requireRun(runId)
  }

  private cancelUnfinished(runId: string): void {
    for (const node of this.storage.listNodeRuns(runId)) {
      if (terminalStates.has(node.state) || node.state === 'SKIPPED') continue
      this.storage.updateNodeRun(node.id, {
        state: 'CANCELLED',
        finishedAt: now(),
        error: 'Execution was stopped',
        durationMs: node.startedAt ? Math.max(0, Date.now() - Date.parse(node.startedAt)) : 0,
      })
      this.emit('node.updated', runId, this.storage.getNodeRun(node.id))
    }
  }

  async approve(runId: string, nodeId: string, approved: boolean, comment?: string): Promise<WorkflowRun> {
    const run = this.requireRun(runId)
    const node = this.storage
      .listNodeRuns(runId)
      .find(
        (item) =>
          item.nodeId === nodeId &&
          item.state === 'WAITING' &&
          normalizeNodeType(item.nodeType) === 'human-approval',
      )
    if (!node || run.state !== 'WAITING')
      throw new WorkflowError('No waiting human approval node was found', 'APPROVAL_NOT_WAITING')
    this.storage.setArtifact(
      runId,
      `approval:${node.activationKey}:${nodeId}`,
      'approval',
      { approved: !!approved, comment: comment ?? null, decidedAt: now() },
      node.id,
    )
    return this.resumeWaiting(runId, node)
  }

  async signal(runId: string, key: string, value: unknown = true): Promise<WorkflowRun> {
    const run = this.requireRun(runId)
    const version = this.storage.getWorkflowVersion(run.workflowId, run.workflowVersion)
    const node = this.storage.listNodeRuns(runId).find((item) => {
      if (item.state !== 'WAITING' || normalizeNodeType(item.nodeType) !== 'wait') return false
      const def = version?.definition.nodes.find((n) => n.id === item.nodeId)
      return String(def?.config.key ?? item.nodeId) === key
    })
    if (!node || run.state !== 'WAITING')
      throw new WorkflowError('No node is waiting for the requested signal', 'NODE_NOT_WAITING')
    if (value === null) throw new WorkflowError('Signal value cannot be null', 'INVALID_SIGNAL')
    this.storage.setArtifact(runId, `wait:${key}`, 'signal', value, node.id)
    return this.resumeWaiting(runId, node)
  }

  private async resumeWaiting(runId: string, node: StoredNodeRun): Promise<WorkflowRun> {
    const active = this.activeRuns.get(runId)
    this.storage.updateNodeRun(node.id, { state: 'READY', error: null })
    if (!active) {
      this.storage.updateRun(runId, { state: 'QUEUED' })
      const queued = this.pending.get(runId)
      if (queued) queued.run.state = 'QUEUED'
      return this.schedule(this.requireRun(runId))
    }
    active.state = 'RUNNING'
    this.storage.updateRun(runId, { state: 'RUNNING' })
    this.emit('run.updated', runId, this.storage.getRun(runId))
    this.enqueue(active, node.nodeId, node.activationKey, node.iteration)
    this.pump(active)
    return active.promise
  }

  waitForRun(runId: string): Promise<WorkflowRun> {
    return (
      this.activeRuns.get(runId)?.promise ??
      this.pending.get(runId)?.promise ??
      Promise.resolve(this.requireRun(runId))
    )
  }

  async runBatch(
    items: Array<{
      workflowId: string
      input?: unknown
      idempotencyKey?: string
      priority?: number
      timeoutMs?: number
    }>,
    concurrency = this.maxBatchConcurrency,
  ): Promise<WorkflowRun[]> {
    const batchId = randomUUID()
    const requests = items.map(({ workflowId, input, ...options }) => {
      const run = this.storage.createRun(workflowId, input ?? null, {
        ...options,
        batchId,
        batchConcurrency: concurrency,
      })
      return run.state === 'QUEUED' ? this.schedule(run, true) : this.waitForRun(run.id)
    })
    this.drain()
    return Promise.all(requests)
  }

  private executeRun(runId: string): Promise<WorkflowRun> {
    const existing = this.activeRuns.get(runId)
    if (existing) return existing.promise
    const run = this.requireRun(runId)
    if (terminalStates.has(run.state)) return Promise.resolve(run)
    const version = this.storage.getWorkflowVersion(run.workflowId, run.workflowVersion)
    try {
      if (!version) throw new WorkflowError('Pinned workflow version is missing', 'VERSION_NOT_FOUND')
      assertValidWorkflow(version.definition, this.registry)
      if (!version.definition.nodes.length)
        throw new WorkflowError('An empty workflow cannot run', 'INVALID_WORKFLOW')
    } catch (error) {
      this.cancelUnfinished(runId)
      this.storage.updateRun(runId, { state: 'FAILED', error: messageOf(error), finishedAt: now() })
      this.log(runId, 'error', messageOf(error))
      const failed = this.requireRun(runId)
      this.emit('run.updated', runId, failed)
      return Promise.resolve(failed)
    }
    let resolve!: (run: WorkflowRun) => void
    const promise = new Promise<WorkflowRun>((done) => {
      resolve = done
    })
    const depth = Number(this.storage.db.prepare('SELECT depth FROM workflow_runs WHERE id = ?').get(runId)!.depth)
    const active: ActiveRun = {
      environment: {},
      id: runId,
      workflowId: run.workflowId,
      definition: version.definition,
      depth,
      batchId: run.batchId,
      triggerNodeId: run.triggerNodeId,
      parentRunId: run.parentRunId,
      controller: new AbortController(),
      state: 'RUNNING',
      queue: [],
      receipts: new Map(),
      scheduled: new Set(),
      running: 0,
      sequence: 0,
      promise,
      resolve,
    }
    this.activeRuns.set(runId, active)
    this.storage.updateRun(runId, {
      state: 'RUNNING',
      startedAt: run.startedAt ?? new Date().toISOString(),
      error: null,
    })
    this.log(runId, 'info', `Run started with pinned workflow version ${run.workflowVersion}`)
    this.emit('run.updated', runId, this.storage.getRun(runId))
    const timeoutMs = Math.min(run.timeoutMs ?? Infinity, version.definition.settings.maxExecutionMs)
    const remaining = timeoutMs - (run.startedAt ? Date.now() - Date.parse(run.startedAt) : 0)
    const expire = () => this.finishRun(active, 'FAILED', null, `Workflow exceeded ${timeoutMs} ms`)
    if (remaining <= 0) expire()
    else {
      active.timer = setTimeout(expire, remaining)
      active.timer.unref()
      try {
        this.restore(active, this.storage.getExecutionValue('workflow_runs', runId, 'input'))
        this.pump(active)
      } catch (error) {
        this.finishRun(active, 'FAILED', null, messageOf(error))
      }
    }
    return promise
  }

  private restore(active: ActiveRun, input: unknown): void {
    const initial = initialValues(active.definition, input)
    active.environment = initial.env
    active.originalInput = initial.input
    input = initial.input
    const existing = this.storage.listNodeRuns(active.id)
    if (active.definition.settings.variables?.length) {
      for (const previous of existing
        .filter((n) => n.state === 'SUCCESS')
        .sort((a, b) => (a.finishedAt ?? '').localeCompare(b.finishedAt ?? ''))) {
        const node = this.definitionNode(active, previous.nodeId)
        if (node.bindings?.outputs?.length)
          active.environment = updatedEnvironment(
            active.definition,
            active.environment,
            node,
            this.storage.getExecutionValue('node_runs', previous.id, 'output'),
          )
      }
    }
    for (const node of existing) {
      if (node.state === 'FAILED' && !node.branches.length) throw new Error(node.error ?? 'Node failed')
      if (['RUNNING', 'READY', 'RETRYING'].includes(node.state))
        this.storage.updateNodeRun(node.id, { state: 'PENDING', error: null })
      if (node.state === 'WAITING') {
        const key =
          normalizeNodeType(node.nodeType) === 'human-approval'
            ? `approval:${node.activationKey}:${node.nodeId}`
            : `wait:${this.definitionNode(active, node.nodeId).config.key ?? node.nodeId}`
        if (this.storage.getExecutionArtifact(active.id, key, node.id) != null)
          this.storage.updateNodeRun(node.id, { state: 'READY', error: null })
      }
    }
    // Rebuild receipts before starting tasks. Terminal successors are deduplicated by activation.
    for (const node of existing) {
      if (
        node.state === 'SUCCESS' ||
        node.state === 'SKIPPED' ||
        (node.state === 'FAILED' && node.branches.length)
      ) {
        this.propagate(active, node, node.state === 'SKIPPED')
      }
    }
    const roots = active.definition.nodes.filter(
      (node) => !active.definition.edges.some((edge) => edge.target === node.id && !isBackEdge(edge)),
    )
    const triggers = roots.filter((node) => this.registry.get(node.type).definition.category === 'trigger')
    const entry =
      active.triggerNodeId ??
      triggers.find((node) => normalizeNodeType(node.type) === 'manual-trigger')?.id ??
      triggers[0]?.id
    if (entry && !triggers.some((node) => node.id === entry))
      throw new WorkflowError('Selected entry is not a trigger', 'INVALID_TRIGGER')
    for (const node of roots) {
      if (!entry || node.id === entry) this.enqueue(active, node.id, '0', 0, input)
      else this.skip(active, node, '0', 0)
    }
  }

  private pump(active: ActiveRun): void {
    if (active.state !== 'RUNNING') return
    active.queue.sort((a, b) => a.sequence - b.sequence)
    while (
      active.running < active.definition.settings.maxConcurrency &&
      active.queue.length &&
      active.state === 'RUNNING'
    ) {
      const task = active.queue.shift()!
      const key = taskKey(task.nodeId, task.activationKey)
      active.scheduled.delete(key)
      const nodeRun = this.storage.getNodeRunByActivation(active.id, task.nodeId, task.activationKey)
      if (!nodeRun || terminalNodeStates.has(nodeRun.state)) continue
      active.running++
      void this.executeTask(active, task, nodeRun)
        .catch((error) => {
          this.finishRun(active, 'FAILED', null, messageOf(error))
        })
        .finally(() => {
          active.running--
          if (this.activeRuns.has(active.id)) {
            this.pump(active)
            this.checkComplete(active)
          }
        })
    }
    this.checkComplete(active)
  }

  private async executeTask(active: ActiveRun, task: Task, nodeRun: StoredNodeRun): Promise<void> {
    const node = active.definition.nodes.find((item) => item.id === task.nodeId)!
    const maxAttempts = Math.max(
      node.retry.maxAttempts,
      normalizeNodeType(node.type) === 'retry' ? Number(node.config.maxAttempts ?? 1) : 1,
    )
    for (let attempt = nodeRun.attempt; attempt <= maxAttempts; attempt++) {
      if (isStopped(active)) return
      if (active.state === 'PAUSED') {
        this.enqueue(active, task.nodeId, task.activationKey, task.iteration)
        return
      }
      const startedAt = new Date().toISOString()
      const started = Date.now()
      this.storage.updateNodeRun(nodeRun.id, { state: 'RUNNING', attempt, startedAt, error: null })
      this.emit('node.updated', active.id, this.storage.getNodeRun(nodeRun.id))
      const attemptController = new AbortController()
      const abort = () => attemptController.abort()
      active.controller.signal.addEventListener('abort', abort, { once: true })
      try {
        const inputData = asInputEnvelope(this.storage.getExecutionValue('node_runs', nodeRun.id, 'input'))
        const sources = this.sources(active, task)
        const vars = {
          ...sources,
          nodes: sources,
          env: active.environment,
          run: active.originalInput,
          iteration: task.iteration,
        }
        const raw = inputData.value
        // A loop return carries the body result, not a fresh entry through the default input port.
        if (node.bindings?.inputs?.length && !(isLoop(node) && task.iteration > 0)) {
          inputData.value = mappedValue(
            node.bindings.inputs,
            raw,
            { ...vars, input: raw, $json: raw, $input: raw },
            '输入',
          )
          const port = this.registry.get(node.type).definition.inputs.find((p) => p.name === 'default')
          if (port && !matchesPortType(inputData.value, port.type))
            throw new WorkflowError(
              '映射后的输入应为 ' + port.type + '，可用 $ 直接传递整个值',
              'PORT_VALUE_MISMATCH',
            )
          this.storage.updateNodeRun(nodeRun.id, { input: { ...inputData, raw } })
        }
        this.childKeys.set(attemptController.signal, `child:${active.id}:${nodeRun.id}:${attempt}`)
        const context = this.createContext(active, node, task, inputData, attemptController.signal, vars)
        if (normalizeNodeType(node.type) === 'delay' && nodeRun.startedAt && nodeRun.state === 'PENDING') {
          const elapsed = Math.max(0, Date.now() - Date.parse(nodeRun.startedAt))
          context.sleep = (ms) => sleepSyncCheck(Math.max(0, ms - elapsed), attemptController.signal)
        }
        const result = await this.withTimeout(
          this.registry.getExecutable(node.type).execute(context),
          node.timeoutMs,
          attemptController,
        )
        if (isStopped(active)) return
        const branches = result.branches ?? ['default']
        const output = mappedValue(
          node.bindings?.outputs,
          result.output,
          {
            ...vars,
            input: inputData.value,
            $input: inputData.value,
            $json: inputData.value,
            output: result.output,
          },
          '输出',
        )
        const environment = updatedEnvironment(active.definition, active.environment, node, output)
        const conditions = this.edgeConditions(active, task, branches, output, environment)
        this.assertRuntimePortTypes(active, node.id, branches, output, conditions)
        const loopState =
          normalizeNodeType(node.type) === 'loop' && node.bindings?.outputs?.length && branches.includes('loop')
            ? result.output
            : undefined
        this.storage.updateNodeRun(nodeRun.id, {
          state: 'SUCCESS',
          // Journal control decisions with the activation. Later variable changes must not reroute a replay.
          ...(loopState !== undefined || conditions
            ? { input: { ...inputData, raw, loopState, conditions } }
            : {}),
          output,
          branches,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - started,
          tokens: result.tokens ?? null,
          error: null,
        })
        active.environment = environment
        this.log(active.id, 'info', `Node ${node.id} succeeded`, { input: inputData.value, output }, nodeRun.id)
        const saved = this.storage.getNodeRun(nodeRun.id)
        this.emit('node.updated', active.id, saved)
        this.propagate(active, saved, false)
        return
      } catch (error) {
        if (isStopped(active)) return
        if (error instanceof NodeWaitError) {
          this.storage.updateNodeRun(nodeRun.id, { state: 'WAITING', error: error.message, finishedAt: null })
          this.emit('node.updated', active.id, this.storage.getNodeRun(nodeRun.id))
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        if (attempt < maxAttempts) {
          this.storage.updateNodeRun(nodeRun.id, {
            state: 'RETRYING',
            attempt: attempt + 1,
            error: message,
            durationMs: Date.now() - started,
          })
          this.log(
            active.id,
            'warn',
            `Node ${node.id} attempt ${attempt} failed; retrying`,
            { error: message },
            nodeRun.id,
          )
          const delay =
            node.retry.backoff === 'exponential' ? node.retry.delayMs * 2 ** (attempt - 1) : node.retry.delayMs
          if (delay) await sleepSyncCheck(Math.min(delay, 86_400_000), active.controller.signal).catch(() => {})
          if (isStopped(active)) return
          nodeRun = this.storage.getNodeRun(nodeRun.id)
          continue
        }
        const output = {
          message: message,
          nodeId: node.id,
          code: error instanceof WorkflowError ? error.code : 'NODE_FAILED',
          ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
        }
        const hasHandler = active.definition.edges.some(
          (edge) => edge.source === node.id && edge.sourceHandle === 'error',
        )
        const branches =
          node.onError === 'error-branch' && hasHandler
            ? ['error']
            : node.onError === 'continue'
              ? ['default']
              : []
        this.storage.updateNodeRun(nodeRun.id, {
          state: 'FAILED',
          output,
          error: message,
          branches,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - started,
        })
        this.log(
          active.id,
          'error',
          `Node ${node.id} failed: ${message}`,
          { input: asInputEnvelope(nodeRun.input), error: output },
          nodeRun.id,
        )
        const saved = this.storage.getNodeRun(nodeRun.id)
        this.emit('node.updated', active.id, saved)
        if (branches.length) this.propagate(active, saved, false)
        else this.finishRun(active, 'FAILED', null, message)
        return
      } finally {
        active.controller.signal.removeEventListener('abort', abort)
      }
    }
  }

  private edgeConditions(
    active: ActiveRun,
    task: Task,
    branches: string[],
    output: unknown,
    env: Record<string, unknown>,
  ) {
    const edges = active.definition.edges.filter(
      (e) => e.source === task.nodeId && e.condition && branches.includes(e.sourceHandle ?? 'default'),
    )
    if (!edges.length) return
    const nodes = { ...this.sources(active, task), [task.nodeId]: output }
    const scope = {
      ...nodes,
      nodes,
      input: output,
      output,
      source: output,
      run: active.originalInput,
      env,
      iteration: task.iteration,
    }
    return Object.fromEntries(edges.map((e) => [e.id, Boolean(evaluateExpression(e.condition!, scope))]))
  }

  private assertRuntimePortTypes(
    active: ActiveRun,
    nodeId: string,
    branches: string[],
    output: unknown,
    conditions?: Record<string, boolean>,
  ): void {
    const source = this.definitionNode(active, nodeId)
    const sourceDefinition = this.registry.get(source.type).definition
    for (const edge of active.definition.edges.filter(
      (item) => item.source === nodeId && branches.includes(item.sourceHandle ?? 'default'),
    )) {
      if (conditions?.[edge.id] === false) continue
      const target = this.definitionNode(active, edge.target)
      const targetDefinition = this.registry.get(target.type).definition
      const sourcePort = sourceDefinition.outputs.find((port) => port.name === (edge.sourceHandle ?? 'default'))
      const targetPort = targetDefinition.inputs.find((port) => port.name === (edge.targetHandle ?? 'default'))
      if (sourcePort && !source.bindings?.outputs?.length && !matchesPortType(output, sourcePort.type)) {
        throw new WorkflowError(
          `Node ${source.id} output ${sourcePort.name} expected ${sourcePort.type}, received ${describeValue(output)}`,
          'PORT_VALUE_MISMATCH',
        )
      }
      const value = this.edgeValue(source, target, edge, output)
      if (targetPort && !target.bindings?.inputs?.length && !matchesPortType(value, targetPort.type)) {
        throw new WorkflowError(
          `Edge ${edge.id} delivers ${describeValue(output)} to ${target.id}.${targetPort.name}, which requires ${targetPort.type}`,
          'PORT_VALUE_MISMATCH',
        )
      }
    }
  }

  private async withTimeout(
    promise: Promise<NodeExecutionResult>,
    timeoutMs: number,
    controller: AbortController,
  ): Promise<NodeExecutionResult> {
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new TimeoutError(timeoutMs))
            controller.abort()
          }, timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  // Follow the receipts that actually activated this node. This keeps values
  // from skipped branches, other entry points and earlier iterations out.
  private sources(active: ActiveRun, task: Task) {
    const result: Record<string, unknown> = Object.create(null)
    const pending = new Set([taskKey(task.nodeId, task.activationKey)])
    for (const key of pending) {
      const [id, activation] = key.split('\u0000')
      const original = activation.endsWith('/' + id + ':' + iterationOf(activation))
        ? taskKey(id, parentScope(activation))
        : key
      for (const receipt of active.receipts.get(original)?.values() ?? []) {
        if (!receipt.active || receipt.sourceId === task.nodeId) continue
        if (!Object.hasOwn(result, receipt.sourceId)) result[receipt.sourceId] = receipt.sourceOutput
        pending.add(receipt.from)
      }
    }
    return result
  }

  private createContext(
    active: ActiveRun,
    node: WorkflowNode,
    task: Task,
    inputData: { value: unknown; inputs: Record<string, unknown> },
    signal: AbortSignal,
    variables: Record<string, unknown>,
  ): NodeContext {
    const scope = () => ({
      ...variables,
      input: inputData.value,
      $json: inputData.value,
      $input: inputData.value,
      iteration: task.iteration,
    })
    const evaluate = (expression: string, additional: Record<string, unknown> = {}) =>
      evaluateExpression(expression, { ...scope(), ...additional })
    return {
      node,
      config: node.config,
      input: inputData.value,
      inputs: inputData.inputs,
      workflow: active.definition,
      workflowId: active.workflowId,
      runId: active.id,
      parentRunId: active.parentRunId,
      depth: active.depth,
      iteration: task.iteration,
      activationKey: task.activationKey,
      signal,
      storage: this.storage,
      adapters: this.adapters,
      maxLoopIterations: active.definition.settings.maxLoopIterations,
      logger: {
        debug: (message, data) => {
          this.log(
            active.id,
            'debug',
            message,
            data,
            this.storage.getNodeRunByActivation(active.id, node.id, task.activationKey)?.id,
          )
        },
        info: (message, data) => {
          this.log(
            active.id,
            'info',
            message,
            data,
            this.storage.getNodeRunByActivation(active.id, node.id, task.activationKey)?.id,
          )
        },
        warn: (message, data) => {
          this.log(
            active.id,
            'warn',
            message,
            data,
            this.storage.getNodeRunByActivation(active.id, node.id, task.activationKey)?.id,
          )
        },
        error: (message, data) => {
          this.log(
            active.id,
            'error',
            message,
            data,
            this.storage.getNodeRunByActivation(active.id, node.id, task.activationKey)?.id,
          )
        },
      },
      evaluate,
      render: (value, additional = {}) => renderTemplate(value, { ...scope(), ...additional }),
      getCredential: async (id) => {
        const credential = this.storage.getCredential(id, true)
        if (!credential || !('values' in credential))
          throw new WorkflowError(`Credential ${id} not found`, 'CREDENTIAL_NOT_FOUND')
        return credential.values
      },
      sleep: (ms) => sleepSyncCheck(ms, signal),
    }
  }

  private enqueue(
    active: ActiveRun,
    nodeId: string,
    activationKey: string,
    iteration: number,
    inputOverride?: unknown,
  ): void {
    if (active.state === 'CANCELLED' || active.state === 'FAILED') return
    const key = taskKey(nodeId, activationKey)
    if (active.scheduled.has(key)) return
    const previous = this.storage.getNodeRunByActivation(active.id, nodeId, activationKey)
    if (previous && terminalNodeStates.has(previous.state)) return
    const inputs = this.collectInputs(active, nodeId, activationKey)
    const input = inputOverride !== undefined ? inputOverride : this.inputFromTokens(inputs)
    if (normalizeNodeType(this.definitionNode(active, nodeId).type) === 'loop' && iteration > 0) {
      const parent = parentScope(activationKey)
      const priorKey = iteration === 1 ? parent : `${parent}/${nodeId}:${iteration - 1}`
      const prior = this.storage.getNodeRunByActivation(active.id, nodeId, priorKey)
      if (prior) {
        const envelope = this.storage.getExecutionValue('node_runs', prior.id, 'input') as {
          loopState?: unknown
        } | null
        inputs.__loop = envelope?.loopState ?? this.storage.getExecutionValue('node_runs', prior.id, 'output')
      }
    }
    this.storage.createNodeRun(
      active.id,
      this.definitionNode(active, nodeId),
      activationKey,
      iteration,
      input,
      inputs,
    )
    active.scheduled.add(key)
    active.queue.push({ nodeId, activationKey, iteration, sequence: active.sequence++ })
  }

  private collectInputs(active: ActiveRun, nodeId: string, activationKey: string): Record<string, unknown> {
    const result: Record<string, unknown> = Object.create(null)
    for (const token of active.receipts.get(taskKey(nodeId, activationKey))?.values() ?? [])
      if (token.active) result[token.sourceId] = token.value
    return result
  }

  private inputFromTokens(inputs: Record<string, unknown>): unknown {
    const values = Object.values(inputs)
    return values.length === 1 ? values[0] : values
  }

  private edgeValue(source: WorkflowNode, target: WorkflowNode, edge: WorkflowEdge, output: unknown) {
    if (
      !source.bindings?.outputs?.length &&
      normalizeNodeType(source.type) === 'loop' &&
      edge.sourceHandle === 'loop' &&
      normalizeNodeType(target.type) === 'map'
    ) {
      return [(output as { item: unknown }).item]
    }
    return output
  }

  private propagate(active: ActiveRun, nodeRun: StoredNodeRun, skipped: boolean): void {
    const source = this.definitionNode(active, nodeRun.nodeId)
    const loop = isLoop(source)
    const output = skipped ? null : this.storage.getExecutionValue('node_runs', nodeRun.id, 'output')
    const edges = active.definition.edges.filter((edge) => edge.source === source.id)
    for (const edge of edges) {
      const handle = edge.sourceHandle ?? 'default'
      const target = this.definitionNode(active, edge.target)
      let activeEdge = !skipped && nodeRun.branches.includes(handle)
      let scope = nodeRun.activationKey
      if (loop) {
        // The body lives in its own iteration scope. Only final completion
        // produces a token in the parent scope, where sibling joins wait.
        const parent = nodeRun.iteration === 0 ? scope : parentScope(scope)
        if (handle === 'loop') {
          if (!activeEdge) continue
          scope = `${parent}/${source.id}:${nodeRun.iteration}`
        } else {
          if (nodeRun.branches.includes('loop')) continue
          scope = parent
        }
      }
      if (activeEdge && edge.condition) {
        const envelope = this.storage.getExecutionValue('node_runs', nodeRun.id, 'input') as {
          conditions?: Record<string, boolean>
        } | null
        activeEdge =
          envelope?.conditions?.[edge.id] ??
          Boolean(evaluateExpression(edge.condition, { input: output, output, source: output }))
      }
      const token: Token = {
        from: taskKey(source.id, nodeRun.activationKey),
        sourceOutput: activeEdge ? output : null,
        edgeId: edge.id,
        sourceId: source.id,
        activationKey: scope,
        iteration: isLoop(target) ? 0 : iterationOf(scope),
        value: activeEdge ? this.edgeValue(source, target, edge, output) : null,
        active: activeEdge,
      }
      if (!isBackEdge(edge)) this.deliver(active, edge.target, token)
      else if (activeEdge) {
        const nextIteration = iterationOf(scope) + 1
        const nextActivation = `${parentScope(scope)}/${edge.target}:${nextIteration}`
        this.deliverBack(active, edge, token, nextActivation, nextIteration)
      }
    }
  }

  private deliverBack(
    active: ActiveRun,
    edge: WorkflowEdge,
    token: Token,
    activationKey: string,
    iteration: number,
  ): void {
    const key = taskKey(edge.target, activationKey)
    active.receipts.set(key, new Map([[edge.id, { ...token, activationKey, iteration }]]))
    this.enqueue(active, edge.target, activationKey, iteration, token.value)
  }

  private deliver(active: ActiveRun, targetId: string, token: Token): void {
    const key = taskKey(targetId, token.activationKey)
    const receipts = active.receipts.get(key) ?? new Map<string, Token>()
    if (receipts.has(token.edgeId)) return
    const target = this.definitionNode(active, targetId)
    const first = normalizeNodeType(target.type) === 'join' && target.config.mode === 'first'
    if (first) {
      if ([...receipts.values()].some((t) => t.active)) return
      if (token.active) {
        const saved = this.storage.getNodeRunByActivation(active.id, targetId, token.activationKey)
        if (saved) {
          const winner = asInputEnvelope(this.storage.getExecutionValue('node_runs', saved.id, 'input')).inputs
          if (!Object.hasOwn(winner, token.sourceId)) return
        }
      }
    }
    receipts.set(token.edgeId, token)
    active.receipts.set(key, receipts)
    if (first && token.active) {
      this.enqueue(active, targetId, token.activationKey, token.iteration)
      return
    }
    const incoming = active.definition.edges.filter((edge) => edge.target === targetId && !isBackEdge(edge))
    if (!incoming.every((edge) => receipts.has(edge.id))) return
    const values = [...receipts.values()]
    if (values.some((item) => item.active)) this.enqueue(active, targetId, token.activationKey, token.iteration)
    else this.skip(active, target, token.activationKey, token.iteration)
  }

  private skip(active: ActiveRun, node: WorkflowNode, activationKey: string, iteration: number): void {
    const created = this.storage.createNodeRun(active.id, node, activationKey, iteration, null, {})
    if (!['READY', 'PENDING'].includes(created.state)) return
    this.storage.updateNodeRun(created.id, { state: 'SKIPPED', output: null, finishedAt: now(), durationMs: 0 })
    const skipped = this.storage.getNodeRun(created.id)
    this.emit('node.updated', active.id, skipped)
    this.propagate(active, skipped, true)
  }

  private checkComplete(active: ActiveRun): void {
    if (!this.activeRuns.has(active.id) || active.running || active.queue.length || active.state !== 'RUNNING')
      return
    const nodes = this.storage.listNodeRuns(active.id)
    if (nodes.some((node) => node.state === 'WAITING')) {
      active.state = 'WAITING'
      this.storage.updateRun(active.id, { state: 'WAITING' })
      this.emit('run.updated', active.id, this.storage.getRun(active.id))
      return
    }
    const successful = nodes.filter((node) => node.state === 'SUCCESS')
    const unfinished = new Set<string>()
    for (const node of successful) {
      if (!isLoop(this.definitionNode(active, node.nodeId))) continue
      const scope = node.iteration === 0 ? node.activationKey : parentScope(node.activationKey)
      const key = taskKey(node.nodeId, scope)
      if (node.branches.includes('loop')) unfinished.add(key)
      else unfinished.delete(key)
    }
    if (unfinished.size || nodes.some((node) => !terminalNodeStates.has(node.state))) {
      this.finishRun(
        active,
        'FAILED',
        null,
        'Workflow stopped before all active paths completed. Check loop next edges and joins.',
      )
      return
    }
    const ends = successful.filter((node) => normalizeNodeType(node.nodeType) === 'end')
    const last = (ends.length ? ends : successful).at(-1)
    const output = last ? this.storage.getExecutionValue('node_runs', last.id, 'output') : null
    this.finishRun(active, 'SUCCESS', output, null)
  }

  private finishRun(
    active: ActiveRun,
    state: 'SUCCESS' | 'FAILED' | 'CANCELLED',
    output: unknown,
    error: string | null,
  ): void {
    if (!this.activeRuns.has(active.id)) return
    if (active.timer) clearTimeout(active.timer)
    if (state !== 'SUCCESS') {
      active.state = state
      active.queue.length = 0
      active.controller.abort()
      this.cancelUnfinished(active.id)
    }
    this.storage.updateRun(active.id, { state, output, error, finishedAt: now() })
    this.log(active.id, state === 'SUCCESS' ? 'info' : state === 'CANCELLED' ? 'warn' : 'error', `Run ${state}`, {
      output,
      error,
    })
    this.activeRuns.delete(active.id)
    const run = this.requireRun(active.id)
    this.emit('run.updated', active.id, run)
    active.resolve(run)
    this.drain()
  }

  private definitionNode(active: ActiveRun, nodeId: string): WorkflowNode {
    const node = active.definition.nodes.find((item) => item.id === nodeId)
    if (!node) throw new WorkflowError(`Node ${nodeId} is absent from the pinned workflow`, 'NODE_NOT_FOUND')
    return node
  }

  private requireRun(runId: string): WorkflowRun {
    const run = this.storage.getRun(runId)
    if (!run) throw new WorkflowError(`Run ${runId} not found`, 'RUN_NOT_FOUND')
    return run
  }

  private log(...args: Parameters<Storage['log']>): void {
    if (this.disposed) return
    const entry = this.storage.log(...args)
    this.emit('log.created', entry.runId, entry)
  }

  private emit(type: ExecutionEvent['type'], runId: string, payload: unknown): void {
    const event: ExecutionEvent = { type, runId, payload, timestamp: new Date().toISOString() }
    this.events.emit(type, event)
    this.events.emit('event', event)
  }
}

function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return 'binary'
  return typeof value
}

function asInputEnvelope(input: unknown): { value: unknown; inputs: Record<string, unknown> } {
  const envelope =
    input && typeof input === 'object' && 'value' in input && 'inputs' in input
      ? (input as { value: unknown; inputs: unknown })
      : { value: input, inputs: {} }
  return {
    value: 'raw' in envelope ? envelope.raw : envelope.value,
    inputs:
      envelope.inputs && typeof envelope.inputs === 'object' ? (envelope.inputs as Record<string, unknown>) : {},
  }
}
