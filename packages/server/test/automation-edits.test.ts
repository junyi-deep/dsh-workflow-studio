import { expect, it } from 'vitest'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'
import { createStandaloneServices } from '../src/index.js'
import { csrf, withApp } from './helpers.js'

const cron = '* * * * *'
const timezone = 'UTC'
const timer = { cron, timezone, enabled: true }
function flow(type = 'manual-trigger') {
  const position = { x: 0, y: 0 }
  return workflowDefinitionSchema.parse({
    name: 'Example',
    nodes: [
      {
        id: 'start',
        name: 'Start',
        type,
        position,
        config: type === 'schedule-trigger' ? { cron, timezone } : {},
      },
      { id: 'end', name: 'End', type: 'end', position },
    ],
    edges: [{ id: 'edge', source: 'start', target: 'end' }],
  })
}

it('preserves live schedules on a canvas save and rejects unsafe automatic changes without changing the live definition', async () => {
  const { services, schedules } = createStandaloneServices({ recover: false })
  await withApp(services, async (app) => {
    const wf = await services.workflows.create(flow())
    const plan = schedules.save({ ...timer, workflowId: wf.id })
    const patch = (definition: unknown, expectedVersion: number) =>
      app.inject({
        method: 'PATCH',
        url: '/api/workflows/' + wf.id,
        headers: csrf,
        payload: { definition, expectedVersion, preserveAutomation: true },
      })
    const renamed = { ...wf.definition, name: 'New' }
    expect((await patch(renamed, 1)).statusCode).toBe(200)
    expect(schedules.list()[0]).toMatchObject({ ...plan, workflowVersion: 2 })
    const risky = structuredClone(renamed)
    risky.nodes[1]!.risk = 'high'
    expect((await patch(risky, 2)).json().error.code).toBe('AUTOMATION_REVIEW')
    expect((await patch(renamed, 1)).statusCode).toBe(409)
    expect((await services.workflows.get(wf.id)).definition).toEqual(renamed)
    expect(schedules.list()[0]).toMatchObject({ ...plan, workflowVersion: 2 })
    expect((await services.workflows.version!(wf.id, 1)).definition.name).toBe('Example')
  })
})

it('rejects a second clock on the same entry in either order and keeps different inputs independent', async () => {
  const { services, schedules } = createStandaloneServices({ recover: false })
  try {
    const wf = await services.workflows.create(flow('schedule-trigger'))
    const config = { ...timer, workflowId: wf.id }
    const plan = schedules.save(config)
    expect(() => schedules.save(config)).toThrow(/相同时间/)
    await expect(services.workflows.activate!(wf.id, 1, true)).rejects.toMatchObject({ code: 'TIMER_CONFLICT' })
    schedules.delete(plan.id)
    await services.workflows.activate!(wf.id, 1, true)
    expect(() => schedules.save(config)).toThrow(/已有时间规则/)
    const other = await services.workflows.create(flow())
    for (const item of [1, 2]) schedules.save({ ...timer, workflowId: other.id, input: { item } })
    expect(schedules.list()).toHaveLength(2)
  } finally {
    await services.close!()
  }
})

it('rolls back the queued run and workflow statistics if the slot cannot be persisted', async () => {
  const { services, schedules, storage } = createStandaloneServices({ recover: false })
  try {
    const wf = await services.workflows.create(flow())
    const plan = schedules.save({ ...timer, workflowId: wf.id })
    storage.db.exec(
      "CREATE TEMP TRIGGER fail_slot BEFORE UPDATE ON workflow_schedules WHEN NEW.enabled=1 BEGIN SELECT RAISE(ABORT,'test'); END",
    )
    schedules.tick(new Date(plan.nextRunAt!))
    expect((await services.workflows.get(wf.id)).runCount).toBe(0)
    expect(schedules.list()[0]).toMatchObject({ enabled: false, lastRunAt: null, missedAt: plan.nextRunAt })
    expect(storage.listRuns(['QUEUED', 'RUNNING', 'SUCCESS'])).toHaveLength(0)
  } finally {
    await services.close!()
  }
})

it('reports overlap across timezones and excludes the schedule being edited', async () => {
  const { services, schedules } = createStandaloneServices({ recover: false })
  await withApp(services, async (app) => {
    const wf = await services.workflows.create(flow())
    const plan = schedules.save({ ...timer, cron: '0 1 * * *', workflowId: wf.id })
    const preview = async (exclude?: string) =>
      (
        await app.inject({
          method: 'POST',
          url: '/api/schedules/preview',
          headers: csrf,
          payload: { workflowId: wf.id, timezone: 'Asia/Shanghai', cron: '0 9 * * 1-5', exclude },
        })
      ).json()
    const result = await preview()
    expect(result.dates).toHaveLength(3)
    expect(result.overlap).toEqual(result.dates)
    expect((await preview(plan.id)).overlap).toEqual([])
  })
})

it('skips a second clock tick while the first run is still active', async () => {
  const { services, triggerManager, storage } = createStandaloneServices({ recover: false })
  try {
    const wf = await services.workflows.create(flow('schedule-trigger'))
    await services.workflows.activate!(wf.id, 1, true)
    const run = storage.createRun(wf.id, null, {
      triggerNodeId: 'start',
      idempotencyKey: 'schedule:start:previous',
    })
    triggerManager.tick(new Date(Date.now() + 60000))
    expect((await services.workflows.get(wf.id)).runCount).toBe(1)
    expect(storage.getRun(run.id)?.state).toBe('QUEUED')
  } finally {
    await services.close!()
  }
})
