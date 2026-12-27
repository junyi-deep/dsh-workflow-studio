import { describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { workflowDefinitionSchema, type WorkflowNode } from '@dsh-workflow/shared'
import { createStandaloneServices } from '../src/index.js'

function node(id: string, type: string, config: Record<string, unknown> = {}): WorkflowNode {
  return {
    id,
    type,
    name: id,
    position: { x: 0, y: 0 },
    config,
    timeoutMs: 5000,
    retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' },
    onError: 'fail',
    risk: 'low',
  }
}
function definition(trigger: WorkflowNode, tail: WorkflowNode[] = []) {
  return workflowDefinitionSchema.parse({
    name: `Trigger ${trigger.type}`,
    nodes: [trigger, ...tail],
    edges: tail.map((item, index) => ({
      id: `edge-${index}`,
      source: index ? tail[index - 1]!.id : trigger.id,
      target: item.id,
      ...(item.type === 'end' && tail[index - 1]?.type === 'human-approval' ? { sourceHandle: 'approved' } : {}),
    })),
  })
}
async function until<T>(read: () => T | undefined | Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await read()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('Timed out waiting for workflow state')
}

describe('real standalone triggers and continuation', () => {
  it('executes Webhook and Event triggers and resumes approval and wait nodes', async () => {
    const { services, storage, triggerManager } = createStandaloneServices({ recover: false })
    try {
      const webhook = await services.workflows.create(
        definition(node('webhook', 'webhook-trigger'), [node('end', 'end')]),
      )
      await services.workflows.activate!(webhook.id, webhook.version, true)
      const started = await services.triggers!.webhook(webhook.id, { body: { order: 42 } }, 'order-42')
      const completed = await until(async () => {
        const run = await services.runs.get(started.id)
        return run.state === 'SUCCESS' ? run : undefined
      })
      expect(completed.output).toMatchObject({ body: { order: 42 } })
      expect((await services.triggers!.webhook(webhook.id, { body: { order: 42 } }, 'order-42')).id).toBe(started.id)

      const event = await services.workflows.create(
        definition(node('event', 'event-trigger', { event: 'orders/created' }), [node('end', 'end')]),
      )
      await services.workflows.activate!(event.id, event.version, true)
      await triggerManager.refresh()
      expect(triggerManager.eventNames()).toEqual(['orders/created'])
      expect(await services.triggers!.emitEvent('orders/created', { id: 7 })).toBe(1)
      expect(await services.triggers!.emitEvent('unrelated', {})).toBe(0)
      const eventRun = await until(async () =>
        (await services.runs.list({ workflowId: event.id, page: 1, pageSize: 10 })).items.find(
          (run) => run.state === 'SUCCESS',
        ),
      )
      expect(eventRun.output).toMatchObject({ event: 'orders/created', payload: { id: 7 } })

      const approval = await services.workflows.create(
        definition(node('start', 'manual-trigger'), [node('approval', 'human-approval'), node('end', 'end')]),
      )
      const approvalStart = await services.workflows.run(approval.id, { input: { amount: 99 } })
      await until(async () =>
        (await services.runs.get(approvalStart.id)).state === 'WAITING' ? approvalStart : undefined,
      )
      await services.triggers!.approve(approvalStart.id, 'approval', true, 'approved by test')
      const approved = await until(async () => {
        const run = await services.runs.get(approvalStart.id)
        return run.state === 'SUCCESS' ? run : undefined
      })
      expect(approved.output).toMatchObject({ approval: { approved: true, comment: 'approved by test' } })

      const waiting = await services.workflows.create(
        definition(node('start', 'manual-trigger'), [node('wait', 'wait', { key: 'release' }), node('end', 'end')]),
      )
      const waitingStart = await services.workflows.run(waiting.id, { input: 'payload' })
      await until(async () =>
        (await services.runs.get(waitingStart.id)).state === 'WAITING' ? waitingStart : undefined,
      )
      await services.triggers!.signal(waitingStart.id, 'release', { ticket: 'DSH-1' })
      const signalled = await until(async () => {
        const run = await services.runs.get(waitingStart.id)
        return run.state === 'SUCCESS' ? run : undefined
      })
      expect(signalled.output).toMatchObject({ input: 'payload', signal: { ticket: 'DSH-1' } })
      expect(storage.getRun(signalled.id)?.state).toBe('SUCCESS')
    } finally {
      await services.close?.()
    }
  })

  it('starts real interval and debounced file-trigger executions', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'dsh-trigger-'))
    const watched = path.join(directory, 'triggers', 'orders.txt')
    const { services, triggerManager } = createStandaloneServices({
      database: path.join(directory, 'studio.sqlite'),
      recover: false,
    })
    try {
      await mkdir(path.dirname(watched), { recursive: true })
      await writeFile(watched, 'initial')
      const interval = await services.workflows.create(
        definition(node('interval', 'interval-trigger', { intervalMs: 1000 }), [node('end', 'end')]),
      )
      await services.workflows.activate!(interval.id, interval.version, true)
      const file = await services.workflows.create(
        definition(node('file', 'file-trigger', { path: 'orders.txt', debounceMs: 50 }), [node('end', 'end')]),
      )
      await services.workflows.activate!(file.id, file.version, true)
      await triggerManager.refresh()
      await writeFile(watched, 'changed')
      const fileRun = await until(async () =>
        (await services.runs.list({ workflowId: file.id, page: 1, pageSize: 10 })).items.find(
          (run) => run.state === 'SUCCESS',
        ),
      )
      expect(fileRun.input).toMatchObject({ path: 'orders.txt', eventType: 'change' })
      const intervalRun = await until(async () =>
        (await services.runs.list({ workflowId: interval.id, page: 1, pageSize: 10 })).items.find(
          (run) => run.state === 'SUCCESS',
        ),
      )
      expect(intervalRun.input).toMatchObject({ intervalMs: 1000 })
    } finally {
      await services.close?.()
      await rm(directory, { recursive: true, force: true })
    }
  }, 10_000)
})
