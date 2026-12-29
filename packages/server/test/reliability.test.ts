import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { workflowDefinitionSchema, type ExecutionEvent, type WorkflowRun } from '@dsh-workflow/shared'
import { createStandaloneServices } from '../src/index.js'
import type { CopilotDebugInput } from '../src/types.js'
import { nextCronDate } from '../src/schedules.js'
import { dayRange } from '../src/queries.js'
import { csrf, withApp } from './helpers.js'

function node(id: string, type: string, config: Record<string, unknown> = {}) {
  return { id, type, name: id, position: { x: 0, y: 0 }, config }
}

function workflow(...nodes: ReturnType<typeof node>[]) {
  return workflowDefinitionSchema.parse({
    name: 'Fixture',
    nodes: [node('start', 'manual-trigger'), ...nodes],
    edges: nodes.map(({ id }, i) => ({ id: 'edge' + i, source: nodes[i - 1]?.id ?? 'start', target: id })),
  })
}

describe('standalone durability and authorization', () => {
  it('blocks ambiguous fan-out at preflight, save and run without rewriting historical workflows', async () => {
    const { services, storage } = createStandaloneServices({ recover: false })
    const valid = workflow(node('step', 'delay', { ms: 1 }), node('end', 'end'))
    const definition = structuredClone(valid)
    definition.nodes.push({ ...definition.nodes[2]!, id: 'other', name: 'other' })
    definition.edges.push({ id: 'extra', source: 'step', target: 'other', condition: 'input.ok' })
    const issue = { code: 'MULTIPLE_DOWNSTREAM', nodeId: 'step', edgeId: 'extra' }
    const current = await services.workflows.create(valid)
    // Loading an old version should leave its edges intact even when running it would be ambiguous.
    const historical = storage.createWorkflow(definition)
    await withApp(services, async (app) => {
      const check = await app.inject({
        method: 'POST',
        url: '/api/workflows/validate',
        headers: csrf,
        payload: { definition },
      })
      expect(check.json()).toMatchObject({ valid: false, errors: [issue] })
      for (const request of [
        { method: 'POST', url: '/api/workflows', payload: { definition } },
        { method: 'PATCH', url: '/api/workflows/' + current.id, payload: { definition, expectedVersion: 1 } },
        { method: 'POST', url: '/api/workflows/' + historical.id + '/run', payload: {} },
      ] as const) {
        const response = await app.inject({ ...request, headers: csrf })
        expect(response.statusCode, response.body).toBe(400)
        expect(response.json()).toMatchObject({ error: { code: 'INVALID_WORKFLOW', details: [issue] } })
      }
      expect(await services.workflows.get(current.id)).toMatchObject({ version: 1, definition: valid })
      expect(await services.workflows.get(historical.id)).toMatchObject({ version: 1, definition, runCount: 0 })
      expect((await services.stats()).workflows).toBe(2)
    })
  })

  it('calculates local schedule slots across weekends, DST changes and invalid dates', () => {
    const friday = new Date('2026-12-25T01:00:00Z')
    expect(nextCronDate('* * * * *', friday, 'UTC').toISOString()).toBe('2026-12-25T01:01:00.000Z')
    expect(nextCronDate('0 9 * * 1-5', friday, 'Asia/Shanghai').toISOString()).toBe('2026-12-28T01:00:00.000Z')
    expect(nextCronDate('0,15-40/10 * * * *', friday, 'UTC').toISOString()).toBe('2026-12-25T01:15:00.000Z')
    expect(dayRange(new Date('2026-03-08T15:00:00Z'), 'America/New_York')).toEqual([
      '2026-03-08T05:00:00.000Z',
      '2026-03-09T04:00:00.000Z',
    ])
    for (const expression of ['* * *', '60 * * * *', '0 3 31 2 *'])
      expect(() => nextCronDate(expression, friday, 'UTC')).toThrow()
    expect(() => nextCronDate('* * * * *', friday, 'Not/AZone')).toThrow()
  })

  it('previews three scheduler slots in the requested timezone without writing a schedule', async () => {
    const { services } = createStandaloneServices({ recover: false })
    await withApp(services, async (app) => {
      const preview = (cron: string, timezone = 'Asia/Shanghai') =>
        app.inject({ method: 'POST', url: '/api/schedules/preview', headers: csrf, payload: { cron, timezone } })
      const result = await preview('12 9 * * 1,3,5')
      expect(result.statusCode).toBe(200)
      const { dates } = result.json<{ dates: string[] }>()
      expect(dates).toHaveLength(3)
      for (const [i, date] of dates.entries()) {
        expect(date).toMatch(/T01:12:00.000Z$/)
        expect([1, 3, 5]).toContain(new Date(date).getUTCDay())
        if (i > 0) expect(date > dates[i - 1]!).toBe(true)
      }
      expect((await preview('0 9 31 2 *')).statusCode).toBe(400)
      expect((await preview('* * * * *', 'Not/AZone')).statusCode).toBe(400)
      expect(await services.schedules.list()).toEqual([])
    })
  })

  it('edits, disables, resumes and deduplicates schedules, reporting missed runs and stale versions', async () => {
    const { services, schedules, engine } = createStandaloneServices({ recover: false })
    await withApp(services, async (app) => {
      const wf = await services.workflows.create(workflow(node('end', 'end')))
      const created = await app.inject({
        method: 'POST',
        url: '/api/schedules',
        headers: csrf,
        payload: { workflowId: wf.id, cron: '* * * * *', timezone: 'UTC' },
      })
      expect(created.statusCode).toBe(201)
      const { id, nextRunAt } = created.json()
      const tick = new Date(nextRunAt)
      schedules.tick(tick)
      schedules.tick(tick)
      const runs = await services.runs.list({ page: 1, pageSize: 10 })
      expect(runs.total).toBe(1)
      expect((await engine.waitForRun(runs.items[0]!.id)).state).toBe('SUCCESS')
      schedules.tick(new Date(+tick + 180000))
      expect(schedules.list()[0]?.missedAt).toBe(new Date(+tick + 60000).toISOString())
      const patch = (payload: object) =>
        app.inject({ method: 'PATCH', url: '/api/schedules/' + id, headers: csrf, payload })
      expect((await patch({ enabled: false })).json()).toMatchObject({
        enabled: false,
        nextRunAt: null,
        timezone: 'UTC',
      })
      expect((await patch({ cron: '5 12 * * *' })).json()).toMatchObject({ enabled: false, cron: '5 12 * * *' })
      expect((await patch({ enabled: true })).json()).toMatchObject({ enabled: true, workflowVersion: 1 })
      await services.workflows.update(wf.id, { ...wf.definition, name: 'v2' }, 1)
      expect(schedules.list()[0]).toMatchObject({ enabled: false, nextRunAt: null })
      expect((await patch({ enabled: true, expectedVersion: 1 })).statusCode).toBe(409)
      const launch = await app.inject({
        method: 'POST',
        url: '/api/workflows/' + wf.id + '/run',
        headers: csrf,
        payload: { version: 1 },
      })
      expect(launch.statusCode).toBe(409)
      expect((await services.workflows.version!(wf.id, 1)).definition.name).toBe('Fixture')
      expect(await services.workflows.impact!(wf.id)).toMatchObject({ runs: 1, schedules: 1, versions: 2 })
      const undo = await app.inject({
        method: 'DELETE',
        url: '/api/workflows/' + wf.id + '?unused=true&expectedVersion=2',
        headers: csrf,
      })
      expect(undo.statusCode).toBe(409)
    })
  })

  it('requires separate authorization for automatic high-risk actions and disarms edited workflows', async () => {
    const { services, triggerManager } = createStandaloneServices({ recover: false })
    await withApp(services, async (app) => {
      const definition = workflow(node('file', 'file-write', { path: 'test.txt', content: 'test' }))
      definition.nodes[0]!.type = 'event-trigger'
      definition.nodes[0]!.config = { event: 'created' }
      const response = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        headers: csrf,
        payload: { definition },
      })
      expect(response.statusCode, response.body).toBe(201)
      const record = response.json()
      expect(record.enabled).toBe(false)
      expect(record.risks).toHaveLength(1)
      expect(triggerManager.emitEvent('created', {})).toBe(0)
      const activate = (confirmRisk: boolean) =>
        app.inject({
          method: 'POST',
          url: '/api/workflows/' + record.id + '/activation',
          headers: csrf,
          payload: { enabled: true, expectedVersion: 1, confirmRisk },
        })
      expect((await activate(false)).statusCode).toBe(409)
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/schedules',
            headers: csrf,
            payload: { workflowId: record.id, cron: '* * * * *' },
          })
        ).statusCode,
      ).toBe(409)
      expect((await activate(true)).json().enabled).toBe(true)
      expect(triggerManager.eventNames()).toEqual(['created'])
      await services.workflows.update(record.id, { ...definition, name: 'v2' }, 1)
      expect(triggerManager.emitEvent('created', {})).toBe(0)
      expect((await activate(true)).statusCode).toBe(409)
    })
  })

  it('selects only the triggered branch and rejects misplaced approval and signal requests', async () => {
    const { services, engine, triggerManager } = createStandaloneServices({ recover: false })
    await withApp(services, async (app) => {
      const definition = workflowDefinitionSchema.parse({
        name: 'Entries',
        nodes: [
          node('a', 'event-trigger', { event: 'first' }),
          node('b', 'event-trigger', { event: 'second' }),
          node('a-end', 'end'),
          node('b-end', 'end'),
        ],
        edges: [
          { id: 'a-edge', source: 'a', target: 'a-end' },
          { id: 'b-edge', source: 'b', target: 'b-end' },
        ],
      })
      const wf = await services.workflows.create(definition)
      await services.workflows.activate!(wf.id, 1, true)
      expect(triggerManager.emitEvent('first', {})).toBe(1)
      const run = (await services.runs.list({ page: 1, pageSize: 1 })).items[0]!
      const result = await engine.waitForRun(run.id)
      expect(result.state).toBe('SUCCESS')
      expect(result.nodes.filter((n) => n.state === 'SUCCESS').map((n) => n.nodeId)).toEqual(['a', 'a-end'])
      for (const [action, payload] of [
        ['approve', { nodeId: 'a', approved: true }],
        ['signal', { key: 'k' }],
      ] as const) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/runs/' + run.id + '/' + action,
          headers: csrf,
          payload,
        })
        expect(response.statusCode, response.body).toBe(409)
      }
    })
  })

  it('bounds actual batch execution concurrency, retaining accepted and failed item positions', async () => {
    const { services, engine } = createStandaloneServices({ recover: false })
    await withApp(services, async (app) => {
      const wf = await services.workflows.create(workflow(node('pause', 'delay', { ms: 50 })))
      const active = new Set<string>()
      let peak = 0
      engine.events.on('run.updated', (event: ExecutionEvent) => {
        const run = event.payload as WorkflowRun
        if (run.state === 'RUNNING') active.add(run.id)
        else active.delete(run.id)
        peak = Math.max(peak, active.size)
      })
      const items = Array.from({ length: 21 }, (_, index) => ({
        workflowId: index === 3 ? randomUUID() : wf.id,
        input: { index },
      }))
      const res = await app.inject({
        method: 'POST',
        url: '/api/runs/batch',
        headers: csrf,
        payload: { items, concurrency: 4 },
      })
      const body = res.json()
      expect(body.summary).toEqual({ total: 21, accepted: 20, failed: 1 })
      expect(body.items[3]).toMatchObject({ index: 3, status: 'failed' })
      const finished = await Promise.all(
        body.items
          .filter((r: { run?: WorkflowRun }) => r.run)
          .map((r: { run: WorkflowRun }) => engine.waitForRun(r.run.id)),
      )
      expect(finished.every((r) => r.state === 'SUCCESS')).toBe(true)
      expect(peak).toBe(4)
      const page = await app.inject({
        method: 'GET',
        url: '/api/runs?batchId=' + body.batchId + '&state=SUCCESS&page=2&pageSize=12',
      })
      expect(page.json().total).toBe(20)
      expect(page.json().items).toHaveLength(8)
    })
  })

  it('protects active references and returns exact counts and sorted pages beyond the first hundred', async () => {
    const { services } = createStandaloneServices({ recover: false, masterKey: randomUUID() })
    await withApp(services, async (app) => {
      const credential = await services.credentials.create({
        name: 'test',
        type: 'api-key',
        fields: { apiKey: 'mockValue' },
      })
      const child = await services.workflows.create(
        workflow(node('api', 'http', { url: 'https://example.test', credentialId: credential.id })),
      )
      const parent = await services.workflows.create(
        workflow(node('child', 'subworkflow', { workflowId: child.id })),
      )
      expect((await services.workflows.impact!(child.id)).references.map((r) => r.id)).toEqual([parent.id])
      expect((await services.credentials.references!(credential.id)).map((r) => r.id)).toEqual([child.id])
      for (const path of ['credentials/' + credential.id, 'workflows/' + child.id]) {
        expect((await app.inject({ method: 'DELETE', url: '/api/' + path, headers: csrf })).statusCode).toBe(409)
      }
      const sample = workflow(node('end', 'end'))
      for (let i = 0; i < 103; i++)
        await services.workflows.create({ ...sample, name: 'Page' + String(i).padStart(3, '0'), tags: ['blue'] })
      const page = (
        await app.inject({
          method: 'GET',
          url: '/api/workflows?search=page&tags=blue&sort=name&order=asc&page=2&pageSize=100',
        })
      ).json()
      expect(page.total).toBe(103)
      expect(page.items.map((item: { definition: { name: string } }) => item.definition.name)).toEqual([
        'Page100',
        'Page101',
        'Page102',
      ])
      expect((await services.stats('UTC')).workflows).toBe(105)
    })
  })

  it('runs a single test in isolation and validates drafts without saving or adding history', async () => {
    const { services } = createStandaloneServices({ recover: false })
    await withApp(services, async (app) => {
      const invalid = workflow(node('bad', 'unknown-type'))
      const checked = await app.inject({
        method: 'POST',
        url: '/api/workflows/validate',
        headers: csrf,
        payload: { definition: invalid },
      })
      expect(checked.json().valid).toBe(false)
      const test = (subject: object) =>
        app.inject({
          method: 'POST',
          url: '/api/nodes/test',
          headers: csrf,
          payload: { node: subject, input: [1, 2, 3] },
        })
      const response = await test(node('map', 'map', { expression: 'item * 2' }))
      expect(response.statusCode, response.body).toBe(200)
      expect(response.json()).toMatchObject({ output: [2, 4, 6], state: 'SUCCESS' })
      expect((await test(node('wait', 'wait', { key: 'release' }))).statusCode).toBe(400)
      expect(await services.stats()).toMatchObject({ workflows: 0, todayRuns: 0 })
    })
  })

  it('preflights model output, binds proposal versions, preserves failed proposals and diagnoses the executed revision', async () => {
    const definition = workflow(node('end', 'end'))
    const generate = vi
      .fn()
      .mockReturnValueOnce(workflow(node('missing', 'unsupported')))
      .mockReturnValue(definition)
    const debug = vi.fn((_: CopilotDebugInput) => ({ explanation: 'diagnosed' }))
    const { services, engine, storage } = createStandaloneServices({
      recover: false,
      dsh: {
        listModels: () => [],
        listSkills: () => [],
        listAgents: () => [],
        copilot: { generate, modify: () => ({ ...definition, name: 'Proposed' }), debug },
      },
    })
    await withApp(services, async (app) => {
      const post = (action: string, payload: object) =>
        app.inject({ method: 'POST', url: '/api/copilot/' + action, headers: csrf, payload })
      const rejected = await post('generate', { prompt: 'bad' })
      expect(rejected.statusCode).toBe(502)
      expect(rejected.json().confirmToken).toBeUndefined()
      const proposal = (await post('generate', { prompt: 'valid' })).json()
      const apply = () => post('apply', { confirmToken: proposal.confirmToken })
      const first = await Promise.all([apply(), apply()])
      expect(first.map((r) => r.statusCode).sort()).toEqual([200, 409])
      const saved = first.find((r) => r.statusCode === 200)!.json().workflow
      const run = await services.workflows.run(saved.id, { input: {} })
      await engine.waitForRun(run.id)
      for (let i = 0; i < 1050; i++) storage.log(run.id, 'info', 'Message ' + i)
      const logs = await services.runs.logs(run.id, { after: 0, limit: 500 })
      expect(logs).toHaveLength(500)
      const page = await services.runs.logs(run.id, { after: logs[499]!.id, limit: 500 })
      expect(page[0]!.id).toBe(logs[499]!.id + 1)
      const changed = (
        await post('modify', { prompt: 'change', workflowId: saved.id, expectedVersion: 1, workflow: definition })
      ).json()
      await services.workflows.update(saved.id, { ...definition, name: 'Current' }, 1)
      expect((await post('apply', { confirmToken: changed.confirmToken })).statusCode).toBe(409)
      const draft = (await post('apply', { confirmToken: changed.confirmToken, draftOnly: true })).json()
      expect(draft.definition.name).toBe('Proposed')
      expect((await services.workflows.get(saved.id)).definition.name).toBe('Current')
      expect((await post('debug', { runId: run.id })).statusCode).toBe(200)
      const evidence = debug.mock.calls[0]![0]
      expect(evidence.workflow.name).toBe('Fixture')
      expect(evidence.logs).toHaveLength(1000)
      expect(evidence.logs.at(-1)?.message).toBe('Message 1049')
    })
  })
})
