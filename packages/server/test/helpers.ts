import { randomUUID } from 'node:crypto'
import {
  workflowDefinitionSchema,
  type Credential,
  type WorkflowDefinition,
  type WorkflowRecord,
  type WorkflowRun,
} from '@dsh-workflow/shared'
import { notFound, StudioError, type StudioServices, type StudioServerOptions, createStudioServer } from '../src/index.js'

export const workflowId = '11111111-1111-4111-8111-111111111111'
export const runId = '22222222-2222-4222-8222-222222222222'
export const now = '2026-12-27T00:00:00.000Z'

export function definition(name = 'Example'): WorkflowDefinition {
  return workflowDefinitionSchema.parse({
    name,
    description: 'Contract test workflow',
    tags: ['test'],
    category: 'testing',
    nodes: [{
      id: 'start',
      type: 'core.log',
      name: 'Start',
      position: { x: 0, y: 0 },
      config: {},
    }],
    edges: [],
  })
}

export function record(input: WorkflowDefinition = definition(), id = workflowId): WorkflowRecord {
  return {
    id,
    version: 1,
    createdAt: now,
    updatedAt: now,
    lastRunAt: null,
    lastRunStatus: null,
    runCount: 0,
    definition: input,
  }
}

export function run(workflow = workflowId): WorkflowRun {
  return {
    id: runId,
    workflowId: workflow,
    workflowVersion: 1,
    parentRunId: null,
    idempotencyKey: null,
    state: 'QUEUED',
    input: null,
    output: null,
    error: null,
    priority: 0,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    nodes: [],
  }
}

export function credential(): Credential {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    name: 'Example credential',
    type: 'api-key',
    fields: ['apiKey'],
    createdAt: now,
    updatedAt: now,
  }
}

export function makeServices(): StudioServices {
  const workflows = new Map<string, WorkflowRecord>()
  return {
    capabilities: () => ({
      dsh: { available: false, version: null, reason: 'not configured' },
      models: false,
      agents: false,
      skills: false,
      browser: false,
      recorder: false,
      persistence: 'sqlite',
    }),
    stats: () => ({ workflows: workflows.size, running: 0, success: 0, failed: 0, todayRuns: 0, averageDurationMs: 0, successRate: 0, schedules: 0, recentRuns: [] }),
    nodes: () => [],
    workflows: {
      list: (query) => {
        const items = [...workflows.values()]
        const start = (query.page - 1) * query.pageSize
        return { items: items.slice(start, start + query.pageSize), total: items.length, page: query.page, pageSize: query.pageSize }
      },
      get: (id) => {
        const workflow = workflows.get(id)
        if (!workflow) throw notFound('Workflow', id)
        return workflow
      },
      create: (input) => {
        const workflow = record(input, randomUUID())
        workflows.set(workflow.id, workflow)
        return workflow
      },
      update: (id, input, expectedVersion) => {
        const current = workflows.get(id)
        if (!current) throw notFound('Workflow', id)
        if (expectedVersion !== undefined && expectedVersion !== current.version) throw new StudioError(409, 'VERSION_CONFLICT', 'Workflow version conflict')
        const updated = { ...current, definition: input, version: current.version + 1, updatedAt: '2026-12-27T00:00:01.000Z' }
        workflows.set(id, updated)
        return updated
      },
      delete: (id) => {
        if (!workflows.delete(id)) throw notFound('Workflow', id)
      },
      versions: (id) => {
        const workflow = workflows.get(id)
        if (!workflow) throw notFound('Workflow', id)
        return [workflow]
      },
      validate: () => ({ valid: true, errors: [], warnings: [] }),
      run: (id) => {
        if (!workflows.has(id)) throw notFound('Workflow', id)
        return run(id)
      },
      restore: (id, version) => {
        const workflow = workflows.get(id)
        if (!workflow) throw notFound('Workflow', id)
        return { ...workflow, version }
      },
    },
    runs: {
      list: (query) => ({ items: [], total: 0, page: query.page, pageSize: query.pageSize }),
      get: () => run(),
      logs: () => [],
      cancel: () => ({ ...run(), state: 'CANCELLED' }),
      pause: () => ({ ...run(), state: 'PAUSED' }),
      resume: () => ({ ...run(), state: 'RUNNING' }),
      retry: () => run(),
    },
    credentials: {
      list: () => [credential()],
      create: () => credential(),
      delete: () => undefined,
    },
    schedules: {
      list: () => [],
      create: (input) => ({ ...input, id: randomUUID(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
      delete: () => undefined,
    },
    events: { subscribe: () => () => undefined },
  }
}

export async function withApp(
  services: StudioServices,
  test: (app: ReturnType<typeof createStudioServer>) => Promise<void>,
  options: StudioServerOptions = {},
): Promise<void> {
  const app = createStudioServer(services, options)
  try {
    await app.ready()
    await test(app)
  } finally {
    await app.close()
  }
}

export const csrf = { 'x-studio-csrf': '1' }
