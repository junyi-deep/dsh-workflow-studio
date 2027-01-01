export * from './downstream.js'
import { z } from 'zod'
import { bindingsSchema, dataFieldSchema } from './fields.js'
export * from './fields.js'

export const jsonValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(jsonValueSchema), z.record(z.string(), jsonValueSchema)]),
)

export const retryPolicySchema = z.object({
  maxAttempts: z.number().int().min(1).max(20).default(1),
  delayMs: z.number().int().min(0).max(300_000).default(0),
  backoff: z.enum(['fixed', 'exponential']).default('fixed'),
})

export const workflowNodeSchema = z.object({
  id: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/),
  type: z.string().min(1).max(128),
  name: z.string().min(1).max(160),
  description: z.string().max(1000).optional(),
  position: z.object({ x: z.number(), y: z.number() }),
  config: z.record(z.string(), z.unknown()).default({}),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  bindings: bindingsSchema.optional(),
  timeoutMs: z.number().int().min(1).max(3_600_000).default(30_000),
  retry: retryPolicySchema.default({ maxAttempts: 1, delayMs: 0, backoff: 'fixed' }),
  onError: z.enum(['fail', 'continue', 'error-branch']).default('fail'),
  risk: z.enum(['low', 'medium', 'high']).default('low'),
})

export const workflowEdgeSchema = z.object({
  id: z.string().min(1).max(160),
  source: z.string().min(1),
  target: z.string().min(1),
  sourceHandle: z.string().optional(),
  targetHandle: z.string().optional(),
  condition: z.string().max(2000).optional(),
})

export const workflowDefinitionSchema = z.object({
  schemaVersion: z.literal('1.0').default('1.0'),
  name: z.string().min(1).max(160),
  description: z.string().max(2000).default(''),
  tags: z.array(z.string().max(40)).max(20).default([]),
  category: z.string().max(60).default('general'),
  favorite: z.boolean().default(false),
  exampleInput: z.unknown().optional(),
  nodes: z.array(workflowNodeSchema).max(1000),
  edges: z.array(workflowEdgeSchema).max(3000),
  settings: z.object({
    variables: z.array(dataFieldSchema).max(100).optional(),
    workspaceId: z.string().trim().min(1).max(256).optional(),
    sessionId: z.string().trim().min(1).max(256).optional(),
    maxConcurrency: z.number().int().min(1).max(100).default(4),
    maxExecutionMs: z.number().int().min(1000).max(86_400_000).default(3_600_000),
    maxLoopIterations: z.number().int().min(1).max(100_000).default(1000),
    maxSubworkflowDepth: z.number().int().min(1).max(20).default(5),
    timezone: z.string().default('Asia/Shanghai'),
  }).default({ maxConcurrency: 4, maxExecutionMs: 3_600_000, maxLoopIterations: 1000, maxSubworkflowDepth: 5, timezone: 'Asia/Shanghai' }),
})

export const nodeRunStateSchema = z.enum(['PENDING', 'READY', 'RUNNING', 'WAITING', 'SUCCESS', 'FAILED', 'SKIPPED', 'CANCELLED', 'RETRYING'])
export const executionStateSchema = z.enum(['CREATED', 'QUEUED', 'RUNNING', 'PAUSED', 'WAITING', 'SUCCESS', 'FAILED', 'CANCELLED'])

export const workflowRecordSchema = z.object({
  id: z.string().uuid(),
  version: z.number().int().positive(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastRunAt: z.string().datetime().nullable(),
  lastRunStatus: executionStateSchema.nullable(),
  runCount: z.number().int().nonnegative(),
  definition: workflowDefinitionSchema,
})

export const nodeRunSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  nodeId: z.string(),
  nodeType: z.string(),
  iteration: z.number().int().nonnegative(),
  state: nodeRunStateSchema,
  input: z.unknown(),
  output: z.unknown(),
  error: z.string().nullable(),
  attempt: z.number().int().positive(),
  attempts: z.array(z.object({
    attempt: z.number().int().positive(),
    state: nodeRunStateSchema,
    startedAt: z.string().datetime(),
    finishedAt: z.string().datetime().nullable(),
    durationMs: z.number().nonnegative().nullable(),
    error: z.string().nullable(),
  })).optional(),
  startedAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(),
  durationMs: z.number().nonnegative().nullable(),
  tokens: z.number().int().nonnegative().nullable(),
})

export const executionLogSchema = z.object({
  id: z.number().int(),
  runId: z.string().uuid(),
  nodeRunId: z.string().uuid().nullable(),
  level: z.enum(['debug', 'info', 'warn', 'error']),
  message: z.string(),
  data: z.unknown().optional(),
  createdAt: z.string().datetime(),
})

export const workflowRunSchema = z.object({
  id: z.string().uuid(),
  workflowId: z.string().uuid(),
  workflowVersion: z.number().int().positive(),
  parentRunId: z.string().uuid().nullable(),
  idempotencyKey: z.string().nullable(),
  state: executionStateSchema,
  input: z.unknown(),
  output: z.unknown(),
  error: z.string().nullable(),
  priority: z.number().int(),
  batchId: z.string().optional(),
  batchConcurrency: z.number().int().min(1).max(20).optional(),
  triggerNodeId: z.string().optional(),
  timeoutMs: z.number().int().min(1).max(86_400_000).optional(),
  createdAt: z.string().datetime(),
  startedAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(),
  durationMs: z.number().nonnegative().nullable(),
  nodes: z.array(nodeRunSchema).default([]),
})

export const nodeDefinitionSchema = z.object({
  type: z.string(),
  name: z.string(),
  description: z.string(),
  category: z.string(),
  version: z.string(),
  inputs: z.array(z.object({ name: z.string(), type: z.string(), required: z.boolean().default(false) })),
  outputs: z.array(z.object({ name: z.string(), type: z.string() })),
  configSchema: z.record(z.string(), z.unknown()),
  defaultConfig: z.record(z.string(), z.unknown()),
  risk: z.enum(['low', 'medium', 'high']),
  available: z.boolean(),
  unavailableReason: z.string().optional(),
})

export const dashboardStatsSchema = z.object({
  workflows: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  success: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  todayRuns: z.number().int().nonnegative(),
  averageDurationMs: z.number().nonnegative(),
  successRate: z.number().min(0).max(100),
  schedules: z.number().int().nonnegative(),
  recentRuns: z.array(workflowRunSchema),
})

const runTimeoutSchema = z.number().int().min(1).max(86_400_000).optional()
export const runWorkflowInputSchema = z.object({
  input: z.unknown().optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
  priority: z.number().int().min(-100).max(100).optional(),
  timeoutMs: runTimeoutSchema,
  version: z.number().int().positive().optional(),
  expectedVersion: z.number().int().positive().optional(),
  triggerNodeId: z.string().min(1).max(128).optional(),
  confirmRisk: z.boolean().optional(),
})

export const batchRunInputSchema = z.object({
  items: z.array(runWorkflowInputSchema.extend({ workflowId: z.string().uuid() })).min(1).max(500),
  concurrency: z.number().int().min(1).max(20).default(4),
  priority: z.number().int().min(-100).max(100).default(0),
  timeoutMs: runTimeoutSchema,
  confirmRisk: z.boolean().optional(),
})

export const credentialSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(160),
  type: z.enum(['api-key', 'bearer-token', 'basic-auth', 'oauth2', 'cookie', 'database', 'custom']),
  fields: z.array(z.string()),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})

export const codeModeSchema = z.enum(['wasm', 'native', 'off'])
export type CodeMode = z.infer<typeof codeModeSchema>
export const codeSettingsSchema = z.object({
  mode: z.union([codeModeSchema, z.literal('custom')]),
  locked: z.enum(['environment', 'host', 'remote']).optional(),
})
export type CodeSettings = z.infer<typeof codeSettingsSchema>

export const capabilitySchema = z.object({
  dsh: z.object({ available: z.boolean(), version: z.string().nullable(), reason: z.string().nullable() }),
  models: z.boolean(),
  agents: z.boolean(),
  skills: z.boolean(),
  browser: z.boolean(),
  recorder: z.boolean(),
  sandbox: z.boolean().optional(),
  codeSettings: codeSettingsSchema.optional(),
  persistence: z.literal('sqlite'),
})

export type JsonValue = z.infer<typeof jsonValueSchema>
export type RetryPolicy = z.infer<typeof retryPolicySchema>
export type WorkflowNode = z.infer<typeof workflowNodeSchema>
export type WorkflowEdge = z.infer<typeof workflowEdgeSchema>
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>
export type NodeRunState = z.infer<typeof nodeRunStateSchema>
export type ExecutionState = z.infer<typeof executionStateSchema>
export type WorkflowRecord = z.infer<typeof workflowRecordSchema>
export type NodeRun = z.infer<typeof nodeRunSchema>
export type ExecutionLog = z.infer<typeof executionLogSchema>
export type WorkflowRun = z.infer<typeof workflowRunSchema>
export type NodeDefinition = z.infer<typeof nodeDefinitionSchema>
export type DashboardStats = z.infer<typeof dashboardStatsSchema>
export type BatchRunInput = z.infer<typeof batchRunInputSchema>
export type Credential = z.infer<typeof credentialSchema>
export type Capabilities = z.infer<typeof capabilitySchema>

export interface ExecutionEvent {
  type: 'run.updated' | 'node.updated' | 'log.created'
  runId: string
  payload: unknown
  timestamp: string
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown }
}

export const createWorkflowInputSchema = z.object({
  definition: workflowDefinitionSchema,
  draftSessionKey: z.string().uuid().optional(),
})
export const updateWorkflowInputSchema = z.object({ definition: workflowDefinitionSchema, expectedVersion: z.number().int().positive().optional() })
export const copilotInputSchema = z.object({ prompt: z.string().min(1).max(20_000), workflow: workflowDefinitionSchema.optional() })

export * from './recording-input.js'

export { recordedField, recordedText } from './recording-dom.js'
export { browserProblem } from './browser-problem.js'
