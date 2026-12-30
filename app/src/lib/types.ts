import type {DataField} from '@dsh-workflow/shared'
export type ExecutionState =
  'CREATED' | 'QUEUED' | 'RUNNING' | 'PAUSED' | 'WAITING' | 'SUCCESS' | 'FAILED' | 'CANCELLED'
export type NodeRunState =
  'PENDING' | 'READY' | 'RUNNING' | 'WAITING' | 'SUCCESS' | 'FAILED' | 'SKIPPED' | 'CANCELLED' | 'RETRYING'

export interface WorkflowNode {
  id: string
  type: string
  name: string
  description?: string
  position: { x: number; y: number }
  config: Record<string, unknown>
  inputSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  bindings?:{inputs?:DataField[];outputs?:DataField[]}
  timeoutMs: number
  retry: { maxAttempts: number; delayMs: number; backoff: 'fixed' | 'exponential' }
  onError: 'fail' | 'continue' | 'error-branch'
  risk: 'low' | 'medium' | 'high'
}

export interface WorkflowEdge {
  id: string
  source: string
  target: string
  sourceHandle?: string
  targetHandle?: string
  condition?: string
}

export interface WorkflowDefinition {
  schemaVersion: '1.0'
  name: string
  description: string
  tags: string[]
  category: string
  favorite: boolean
  exampleInput?: unknown
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  settings: {
    variables?:DataField[]
    workspaceId?: string
    sessionId?: string
    maxConcurrency: number
    maxExecutionMs: number
    maxLoopIterations: number
    maxSubworkflowDepth: number
    timezone: string
  }
}

export interface WorkflowRecord {
  sessionPending?: boolean
  enabled?: boolean
  risks?: string[]
  id: string
  version: number
  createdAt: string
  updatedAt: string
  lastRunAt: string | null
  lastRunStatus: ExecutionState | null
  runCount: number
  definition: WorkflowDefinition
}

export interface NodeRun {
  id: string
  runId: string
  nodeId: string
  nodeType: string
  iteration: number
  state: NodeRunState
  input: unknown
  output: unknown
  error: string | null
  attempts?: {
    attempt: number
    state: NodeRunState
    startedAt: string
    finishedAt: string | null
    durationMs: number | null
    error: string | null
  }[]
  attempt: number
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  tokens: number | null
}

export interface WorkflowRun {
  id: string
  workflowId: string
  workflowName?: string
  workflowVersion: number
  parentRunId: string | null
  idempotencyKey?: string | null
  state: ExecutionState
  input: unknown
  output: unknown
  error: string | null
  priority?: number
  triggerNodeId?: string
  batchId?: string
  batchConcurrency?: number
  timeoutMs?: number
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  nodes: NodeRun[]
}

export interface ExecutionLog {
  id: number
  runId: string
  nodeRunId: string | null
  level: 'debug' | 'info' | 'warn' | 'error'
  message: string
  data?: unknown
  createdAt: string
}

export interface NodeDefinition {
  type: string
  name: string
  description: string
  category: string
  version: string
  inputs: { name: string; type: string; required: boolean }[]
  outputs: { name: string; type: string }[]
  configSchema: Record<string, unknown>
  defaultConfig: Record<string, unknown>
  risk: 'low' | 'medium' | 'high'
  available: boolean
  unavailableReason?: string
}

export interface DashboardStats {
  trend: { date: string; total: number; success: number; failed: number }[]
  workflows: number
  running: number
  success: number
  failed: number
  todayRuns: number
  averageDurationMs: number
  successRate: number
  schedules: number
  recentRuns: WorkflowRun[]
}

export interface Capabilities {
  dsh: { available: boolean; version: string | null; reason: string | null }
  credentials?: boolean
  sandbox?: boolean
  codeSettings?: import('@dsh-workflow/shared').CodeSettings
  copilot?: boolean
  models: boolean
  agents: boolean
  skills: boolean
  browser: boolean
  recorder: boolean
  persistence: 'sqlite'
}

export interface Credential {
  id: string
  name: string
  type: 'api-key' | 'bearer-token' | 'basic-auth' | 'oauth2' | 'cookie' | 'database' | 'custom'
  fields: string[]
  createdAt: string
  updatedAt: string
}

export interface WorkflowVersion {
  version: number
  createdAt: string
  definition: WorkflowDefinition
}

export interface DshResource {
  id?: string
  name: string
  description?: string
  version?: string
  enabled?: boolean
  [key: string]: unknown
}

export interface Health {
  status: string
  version?: string
  uptime?: number
  [key: string]: unknown
}
