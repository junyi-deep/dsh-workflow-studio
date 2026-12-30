import type {
  Capabilities,
  CodeMode,
  CodeSettings,
  Credential,
  DashboardStats,
  ExecutionEvent,
  ExecutionLog,
  ExecutionState,
  NodeDefinition,
  WorkflowDefinition,
  WorkflowNode,
  WorkflowRecord,
  WorkflowRun,
} from '@dsh-workflow/shared'

export type MaybePromise<T> = T | Promise<T>

export interface Page<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
}

export interface WorkflowOutline {
  id: string
  version: number
  name: string
  nodes: Pick<WorkflowNode, 'id' | 'type' | 'name'>[]
}

export interface WorkflowListQuery {
  search?: string
  tags?: string[]
  category?: string
  recursive?: boolean
  favorite?: boolean
  sort: 'name' | 'createdAt' | 'updatedAt' | 'lastRunAt' | 'runCount'
  order: 'asc' | 'desc'
  page: number
  pageSize: number
}

export interface RunListQuery {
  workflowId?: string
  batchId?: string
  search?: string
  active?: boolean
  state?: ExecutionState
  page: number
  pageSize: number
}

export interface RunLogQuery {
  limit: number
  after?: number
}

export interface RunScreenshot {
  data: Buffer
  contentType: 'image/png' | 'image/jpeg' | 'image/webp'
}

export interface ValidationIssue {
  path: string
  message: string
  code?: string
}

export interface WorkflowValidationResult {
  valid: boolean
  errors: ValidationIssue[]
  warnings: ValidationIssue[]
  risks?: string[]
  plan?: string[]
}

export interface CredentialCreateInput {
  name: string
  type: Credential['type']
  fields: Record<string, unknown>
}

export interface Schedule {
  id: string
  workflowId: string
  cron: string
  timezone: string
  enabled: boolean
  input?: unknown
  createdAt: string
  updatedAt: string
  nextRunAt?: string | null
  lastRunAt?: string | null
  lastError?: string | null
  missedAt?: string | null
  workflowVersion?: number
  triggerNodeId?: string
}

export interface ScheduleCreateInput {
  confirmRisk?: boolean
  expectedVersion?: number
  triggerNodeId?: string
  workflowId: string
  cron: string
  timezone: string
  enabled: boolean
  input?: unknown
}

export interface CopilotContext {
  references?: Record<string, unknown>[]
  analysisOnly?: boolean
}

export interface CopilotGenerateInput extends CopilotContext {
  nodes?: NodeDefinition[]
  prompt: string
  signal?: AbortSignal
  workflow?: WorkflowDefinition
}

export interface CopilotModifyInput extends CopilotContext {
  nodes?: NodeDefinition[]
  signal?: AbortSignal
  prompt: string
  workflow: WorkflowDefinition
}

export interface CopilotExplainInput extends CopilotContext {
  prompt?: string
  signal?: AbortSignal
  workflow: WorkflowDefinition
}

export interface CopilotDebugInput extends CopilotExplainInput {
  run: WorkflowRun
  logs: ExecutionLog[]
  nodeId?: string
}

export interface DshServices {
  automation?: {
    status(): MaybePromise<unknown>
    start(input: { url: string; prompt: string; confirm: true }, services: StudioServices): MaybePromise<unknown>
    cancel(id: string): MaybePromise<unknown>
    close(): MaybePromise<void>
  }
  workspaces?: import('./workspaces.js').WorkspaceProvider
  listModels(): MaybePromise<unknown>
  availability?(): MaybePromise<{ models: boolean; agents: boolean; skills: boolean; copilot: boolean }>
  listSkills(parentId?: string, signal?: AbortSignal): MaybePromise<unknown>
  listAgents(): MaybePromise<unknown>
  copilot?: {
    generate(input: CopilotGenerateInput): MaybePromise<unknown>
    modify(input: CopilotModifyInput): MaybePromise<unknown>
    explain?(input: CopilotExplainInput): MaybePromise<unknown>
    record?(input: { context: unknown; signal: AbortSignal }): MaybePromise<unknown>
    debug?(input: CopilotDebugInput): MaybePromise<unknown>
  }
}

export interface BrowserStartInput {
  url?: string
  cdpEndpoint?: string
}

export interface BrowserSessionInput {
  sessionId: string
}

export interface BrowserGenerateInput {
  sessionId?: string
  recording?: unknown
  prompt?: string
}

export interface BrowserReplayInput {
  desktopTicket?: string
  sessionId?: string
  steps?: unknown
  input?: unknown
}

export type ObservedPage = {
  outline: unknown
  check: (
    steps: import('@dsh-workflow/core').BrowserRecording['steps'],
  ) => Promise<{ checked: number; missing: number[]; deferred: number }>
}
export interface BrowserServices {
  desktop?: {
    available(ticket: string): boolean
    bind(ticket: string, runId: string): void
    inherit(runId: string, parentId?: string): void
    has(runId: string): boolean
  }
  observe?<T>(
    input: { sessionId?: string; url?: string; signal: AbortSignal },
    consume: (page: ObservedPage) => Promise<T>,
  ): Promise<T>
  status(): MaybePromise<unknown>
  start?(input: BrowserStartInput): MaybePromise<unknown>
  stop?(input: BrowserSessionInput): MaybePromise<unknown>
  steps?(input: BrowserSessionInput): MaybePromise<unknown>
  generate?(input: BrowserGenerateInput): MaybePromise<unknown>
  replay?(input: BrowserReplayInput): MaybePromise<unknown>
}

export interface WorkflowReference {
  id: string
  name: string
}

export interface LaunchInput {
  desktopTicket?: string
  input?: unknown
  idempotencyKey?: string
  priority?: number
  expectedVersion?: number
  version?: number
  triggerNodeId?: string
  timeoutMs?: number
  batchId?: string
  batchConcurrency?: number
  confirmRisk?: boolean
}

export interface StudioServices {
  managedSkills?: {
    attach(services: StudioServices): void
    list(scope?: string, signal?: AbortSignal): MaybePromise<unknown>
    update(
      input: {
        scope?: string
        action: 'install' | 'remove'
        items: { kind: 'workflow' | 'browser'; id: string; version: number; alias?: string }[]
        targets: ('claude' | 'dsh' | 'codex')[]
      },
      signal: AbortSignal,
    ): MaybePromise<unknown>
    close(): MaybePromise<void>
  }
  workspaces?: import('./workspaces.js').WorkspaceBindings
  library?: import('./library.js').Library
  browserScripts?: Pick<
    import('@dsh-workflow/core').Storage,
    'listBrowserScripts' | 'getBrowserScript' | 'saveBrowserScript'
  >
  capabilities(): MaybePromise<Capabilities>
  setCodeMode?(mode: CodeMode, confirmNative: boolean): CodeSettings
  stats(timezone?: string): MaybePromise<DashboardStats>
  nodes(): MaybePromise<NodeDefinition[]>
  testNode?(node: WorkflowNode, input: unknown, confirmRisk: boolean,variables?:WorkflowDefinition['settings']['variables']): MaybePromise<unknown>
  preflight?(definition: WorkflowDefinition): MaybePromise<WorkflowValidationResult>
  workflows: {
    outlines?(): MaybePromise<WorkflowOutline[]>
    list(query: WorkflowListQuery): MaybePromise<Page<WorkflowRecord>>
    get(id: string): MaybePromise<WorkflowRecord>
    create(definition: WorkflowDefinition, draftSessionKey?: string): MaybePromise<WorkflowRecord>
    update(id: string, definition: WorkflowDefinition, expectedVersion?: number): MaybePromise<WorkflowRecord>
    delete(id: string, options?: { expectedVersion?: number; unused?: boolean }): MaybePromise<void>
    activate?(
      id: string,
      expectedVersion: number,
      enabled: boolean,
      confirmRisk?: boolean,
    ): MaybePromise<WorkflowRecord>
    impact?(
      id: string,
    ): MaybePromise<{ versions: number; runs: number; schedules: number; references: WorkflowReference[] }>
    version?(id: string, version: number): MaybePromise<WorkflowRecord>
    versions(id: string): MaybePromise<WorkflowRecord[]>
    validate(id: string): MaybePromise<WorkflowValidationResult>
    run(id: string, input: LaunchInput): MaybePromise<WorkflowRun>
    restore(id: string, version: number, expectedVersion?: number): MaybePromise<WorkflowRecord>
  }
  runs: {
    list(query: RunListQuery): MaybePromise<Page<WorkflowRun>>
    get(id: string): MaybePromise<WorkflowRun>
    logs(id: string, query: RunLogQuery): MaybePromise<ExecutionLog[]>
    screenshot?(id: string, nodeRunId: string, step?: number): MaybePromise<RunScreenshot>
    cancel(id: string): MaybePromise<WorkflowRun>
    pause(id: string): MaybePromise<WorkflowRun>
    resume(id: string): MaybePromise<WorkflowRun>
    retry(id: string): MaybePromise<WorkflowRun>
    retryFrom?(id: string, nodeId: string): MaybePromise<WorkflowRun>
  }
  credentials: {
    list(): MaybePromise<Credential[]>
    references?(id: string): MaybePromise<WorkflowReference[]>
    create(input: CredentialCreateInput): MaybePromise<Credential>
    delete(id: string): MaybePromise<void>
  }
  schedules: {
    list(): MaybePromise<Schedule[]>
    update?(id: string, patch: Partial<ScheduleCreateInput>): MaybePromise<Schedule>
    create(input: ScheduleCreateInput): MaybePromise<Schedule>
    delete(id: string): MaybePromise<void>
  }
  dsh?: DshServices
  browser?: BrowserServices
  triggers?: {
    webhook(
      workflowId: string,
      payload: unknown,
      idempotencyKey?: string,
      nodeId?: string,
    ): MaybePromise<WorkflowRun>
    emitEvent(name: string, payload: unknown): MaybePromise<number>
    approve(runId: string, nodeId: string, approved: boolean, comment?: string): MaybePromise<WorkflowRun>
    signal(runId: string, key: string, value: unknown): MaybePromise<WorkflowRun>
  }
  events?: {
    subscribe(listener: (event: ExecutionEvent) => void): MaybePromise<() => void>
  }
  close?(): MaybePromise<void>
}

export interface StudioServerOptions {
  /** Defaults to 127.0.0.1. This is used by listen(), not inject(). */
  host?: string
  port?: number
  logger?: boolean
  bodyLimit?: number
  /** Additional allowed browser origins. Loopback HTTP(S) origins are always allowed. */
  allowedOrigins?: string[]
  /** Required to bind a non-loopback host. */
  allowRemote?: boolean
  /** Enables Bearer authentication. Required when allowRemote is true. */
  authToken?: string
  csrfHeader?: string
  copilotTokenTtlMs?: number
}
