import {
  copilotInputSchema,
  createWorkflowInputSchema,
  credentialSchema,
  dataFieldSchema,
  executionLogSchema,
  runWorkflowInputSchema,
  updateWorkflowInputSchema as updateInput,
  workflowDefinitionSchema,
  workflowRunSchema,
  workflowNodeSchema,
} from '@dsh-workflow/shared'
import { z } from 'zod'

export const idParamsSchema = z.object({ id: z.string().uuid() })
export const versionParamsSchema = idParamsSchema.extend({ version: z.coerce.number().int().positive() })
export const nodeRunParamsSchema = idParamsSchema.extend({ nodeRunId: z.string().uuid() })

const booleanQuery = z.enum(['true', 'false']).transform((value) => value === 'true')
const pageSchema = z.coerce.number().int().min(1).default(1)
const pageSizeSchema = z.coerce.number().int().min(1).max(100).default(20)

export const workflowQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  tags: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((value) => {
      if (!value) return undefined
      return (Array.isArray(value) ? value : value.split(','))
        .map((tag) => tag.trim())
        .filter(Boolean)
        .slice(0, 20)
    }),
  category: z.string().max(60).optional(),
  recursive: booleanQuery.optional(),
  favorite: booleanQuery.optional(),
  sort: z.enum(['name', 'createdAt', 'updatedAt', 'lastRunAt', 'runCount']).default('updatedAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
  page: pageSchema,
  pageSize: pageSizeSchema,
})

export const runQuerySchema = z.object({
  batchId: z.string().uuid().optional(),
  search: z.string().trim().max(200).optional(),
  active: booleanQuery.optional(),
  workflowId: z.string().uuid().optional(),
  state: z
    .enum(['CREATED', 'QUEUED', 'RUNNING', 'PAUSED', 'WAITING', 'SUCCESS', 'FAILED', 'CANCELLED'])
    .optional(),
  page: pageSchema,
  pageSize: pageSizeSchema,
})

export const logQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(200),
  after: z.coerce.number().int().nonnegative().optional(),
})

export const createCredentialInputSchema = credentialSchema.pick({ name: true, type: true }).extend({
  fields: z.record(z.string().min(1).max(100), z.unknown()).refine((fields) => Object.keys(fields).length <= 100, {
    message: 'At most 100 credential fields are allowed',
  }),
})

const expectedVersion = z.number().int().positive()
export const activationSchema = z.object({
  enabled: z.boolean(),
  expectedVersion,
  confirmRisk: z.boolean().optional(),
})
export const deleteOptionsSchema = z.object({
  expectedVersion: z.coerce.number().int().positive().optional(),
  unused: booleanQuery.optional(),
})
export const nodeTestSchema = z.object({
  node: workflowNodeSchema,
  variables: z.array(dataFieldSchema).max(100).optional(),
  input: z.unknown().optional(),
  confirmRisk: z.boolean().default(false),
})
export const statsQuerySchema = z.object({ timezone: z.string().trim().min(1).max(100).optional() })

export const scheduleCreateInputSchema = z.object({
  confirmRisk: z.boolean().optional(),
  expectedVersion: expectedVersion.optional(),
  triggerNodeId: z.string().min(1).max(128).optional(),
  workflowId: z.string().uuid(),
  cron: z.string().trim().min(1).max(200),
  timezone: z.string().trim().min(1).max(100).default('Asia/Shanghai'),
  enabled: z.boolean().default(true),
  input: z.unknown().optional(),
})

export const schedulePatchSchema = scheduleCreateInputSchema
  .omit({ timezone: true, enabled: true })
  .extend({
    timezone: z.string().trim().min(1).max(100),
    enabled: z.boolean(),
  })
  .partial()
const librarySource = { workflowId: z.string().uuid(), version: expectedVersion }
const mentionSchema = z.union([
  z.strictObject({ kind: z.literal('workflow') }),
  z.strictObject({ kind: z.literal('workflow'), ...librarySource }),
  z.strictObject({ kind: z.literal('node'), nodeId: workflowNodeSchema.shape.id }),
  z.strictObject({ kind: z.literal('node'), nodeId: workflowNodeSchema.shape.id, ...librarySource }),
  z.strictObject({ kind: z.literal('type'), nodeType: workflowNodeSchema.shape.type }),
])
export type Mention = z.infer<typeof mentionSchema>
const references = z.array(mentionSchema).max(8).optional()
export const copilotGenerateSchema = copilotInputSchema.extend({
  references,
  analysisOnly: z.boolean().optional(),
})
const proposalTarget = {
  workflowId: z.string().uuid().optional(),
  expectedVersion: expectedVersion.optional(),
}
export const copilotModifySchema = copilotGenerateSchema
  .extend({ workflow: workflowDefinitionSchema, ...proposalTarget })
  .refine(
    (value) => Boolean(value.workflowId) === Boolean(value.expectedVersion),
    '工作流 ID 与基础版本必须同时提供',
  )
export const copilotApplySchema = z.object({
  confirmToken: z.string().min(32).max(256),
  draftOnly: z.boolean().optional(),
})
export const copilotExplainSchema = z.object({
  workflow: workflowDefinitionSchema,
  references,
  prompt: copilotInputSchema.shape.prompt.optional(),
})
export const copilotDebugSchema = z.union([
  z.object({ runId: z.string().uuid(), nodeId: z.string().min(1).max(128).optional() }),
  copilotExplainSchema.extend({
    run: workflowRunSchema,
    logs: z.array(executionLogSchema),
    nodeId: z.string().min(1).max(128).optional(),
  }),
])
export const webhookParamsSchema = z.object({ workflowId: z.string().uuid() })
export const approvalInputSchema = z.object({
  nodeId: z.string().min(1).max(128),
  approved: z.boolean(),
  comment: z.string().max(2000).optional(),
})
export const signalInputSchema = z.object({ key: z.string().min(1).max(200), value: z.unknown().optional() })
export const eventTriggerInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  payload: z.unknown().optional(),
})
export const batchRunActionSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(500) })
export const retryFromSchema = z.object({
  nodeId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9_.:-]+$/),
})

const jsonPatchOperationSchema = z
  .object({
    op: z.enum(['add', 'remove', 'replace', 'move', 'copy', 'test']),
    path: z.string().max(20_000),
    from: z.string().max(20_000).optional(),
    value: z.unknown().optional(),
  })
  .superRefine((operation, context) => {
    if (['add', 'replace', 'test'].includes(operation.op) && operation.value === undefined) {
      context.addIssue({ code: 'custom', message: `${operation.op} requires value` })
    }
    if (['move', 'copy'].includes(operation.op) && operation.from === undefined) {
      context.addIssue({ code: 'custom', message: `${operation.op} requires from` })
    }
  })

export const jsonPatchSchema = z.array(jsonPatchOperationSchema).max(5000)

const optionalBrowserAddress = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim() || undefined : value),
  z.string().url().max(2048).optional(),
)
export const browserStartSchema = z
  .object({
    url: optionalBrowserAddress,
    cdpEndpoint: optionalBrowserAddress,
  })
  .default({})
export const browserSessionSchema = z.object({ sessionId: z.string().min(1).max(200) })
export const browserStepsQuerySchema = browserSessionSchema
export const browserGenerateSchema = z
  .object({
    sessionId: browserSessionSchema.shape.sessionId.optional(),
    prompt: z.string().max(20_000).optional(),
    recording: z
      .object({
        version: z.literal('1.0'),
        name: z.string().max(200),
        startedAt: z.string(),
        finishedAt: z.string().optional(),
        initialUrl: z.string().max(8192).optional(),
        steps: z
          .array(
            z.object({
              id: z.string().trim().min(1).max(128),
              timestamp: z.string(),
              operation: z.string(),
              url: z.string().max(8192).optional(),
              locator: z
                .object({
                  kind: z.string(),
                  value: z.string().min(1),
                  options: z.record(z.string(), z.unknown()).optional(),
                })
                .optional(),
              value: z.unknown().optional(),
              sensitive: z.boolean().optional(),
              afterAction: z.boolean().optional(),
              network: z
                .object({
                  method: z.string(),
                  url: z.string(),
                  status: z.number().optional(),
                  resourceType: z.string().optional(),
                })
                .optional(),
            }),
          )
          .max(5000),
      })
      .optional(),
  })
  .refine((value) => Boolean(value.sessionId || value.recording), '请选择录制会话或提供录制内容。')
export const browserReplaySchema = z
  .object({
    desktopTicket: z.string().uuid().optional(),
    sessionId: z.string().min(1).max(200).optional(),
    steps: z.unknown().optional(),
    input: z.unknown().optional(),
  })
  .refine((value) => value.sessionId !== undefined || value.steps !== undefined, {
    message: 'sessionId or steps is required',
  })

export const updateWorkflowInputSchema = updateInput.extend({ preserveAutomation: z.boolean().optional() })
export { createWorkflowInputSchema, runWorkflowInputSchema }
