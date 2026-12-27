import type { NodeDefinition, WorkflowDefinition, WorkflowNode } from '@dsh-workflow/shared'
import type { AdapterPorts } from './adapters.js'
import type { Storage } from './storage.js'

export type PortType = 'any' | 'json' | 'object' | 'array' | 'string' | 'number' | 'boolean' | 'binary' | 'trigger'
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface NodeLogger {
  debug(message: string, data?: unknown): void
  info(message: string, data?: unknown): void
  warn(message: string, data?: unknown): void
  error(message: string, data?: unknown): void
}

export interface NodeContext<TConfig = Record<string, unknown>> {
  readonly node: WorkflowNode
  readonly config: TConfig
  readonly input: unknown
  readonly inputs: Readonly<Record<string, unknown>>
  readonly workflow: WorkflowDefinition
  readonly workflowId: string
  readonly runId: string
  readonly parentRunId: string | null
  readonly depth: number
  readonly iteration: number
  readonly activationKey: string
  readonly signal: AbortSignal
  readonly logger: NodeLogger
  readonly storage: Storage
  readonly adapters: Readonly<AdapterPorts>
  readonly maxLoopIterations: number
  evaluate(expression: string, additionalScope?: Record<string, unknown>): unknown
  render(value: unknown, additionalScope?: Record<string, unknown>): unknown
  getCredential(credentialId: string): Promise<Record<string, unknown>>
  sleep(ms: number): Promise<void>
}

export interface NodeExecutionResult<T = unknown> {
  output: T
  /** Enabled outgoing source handles. Defaults to ["default"]. */
  branches?: string[]
  tokens?: number
}

export interface NodeExecutor<TConfig = Record<string, unknown>> {
  readonly definition: NodeDefinition
  execute(context: NodeContext<TConfig>): Promise<NodeExecutionResult>
}

export interface RegistryOptions {
  adapters?: AdapterPorts
  dataDirectory?: string
  http?: {
    allowedHosts?: string[]
    maxResponseBytes?: number
  }
}

export interface ValidationIssue {
  code: string
  message: string
  nodeId?: string
  edgeId?: string
}

export interface ValidationResult {
  valid: boolean
  errors: ValidationIssue[]
  warnings: ValidationIssue[]
}

export interface RunOptions {
  idempotencyKey?: string
  priority?: number
  batchId?: string
  batchConcurrency?: number
  timeoutMs?: number
  triggerNodeId?: string
  /** Pin a retry to the immutable workflow version used by the original run. */
  version?: number
  parentRunId?: string
  depth?: number
}

export interface EngineOptions extends RegistryOptions {
  maxBatchConcurrency?: number
}

export function normalizeNodeType(type: string): string {
  const normalized = type
    .trim()
    .replace(/[_.\s]+/g, '-')
    .toLowerCase()
  const aliases: Record<string, string> = {
    manual: 'manual-trigger',
    'trigger-manual': 'manual-trigger',
    schedule: 'schedule-trigger',
    'trigger-schedule': 'schedule-trigger',
    webhook: 'webhook-trigger',
    'trigger-webhook': 'webhook-trigger',
    interval: 'interval-trigger',
    'trigger-interval': 'interval-trigger',
    event: 'event-trigger',
    'trigger-event': 'event-trigger',
    file: 'file-trigger',
    'trigger-file': 'file-trigger',
    if: 'if',
    switch: 'switch',
    loop: 'loop',
    while: 'while',
    for: 'for',
    break: 'break',
    continue: 'continue',
    merge: 'merge',
    filter: 'filter',
    map: 'map',
    delay: 'delay',
    wait: 'wait',
    end: 'end',
    http: 'http',
    'http-request': 'http',
    subworkflow: 'subworkflow',
    'sub-workflow': 'subworkflow',
    parallel: 'parallel',
    join: 'join',
    retry: 'retry',
    'error-handler': 'error-handler',
    humanapproval: 'human-approval',
    'human-approval': 'human-approval',
    'data-transform': 'data-transform',
    template: 'template',
    json: 'json',
    csv: 'csv',
    sqlite: 'sqlite',
    'file-read': 'file-read',
    'file-write': 'file-write',
    model: 'model',
    agent: 'agent',
    skill: 'skill',
    browser: 'browser',
    'code-javascript': 'code-javascript',
    'code-typescript': 'code-typescript',
    'code-python': 'code-python',
  }
  return aliases[normalized] ?? normalized
}
