import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { evaluateExpression, renderTemplate, Storage, WorkflowEngine } from '../src/index.js'
import { customExecutor, edge, node, until, workflow } from './helpers.js'

const cleanup: Array<() => void> = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
})

function open(database = ':memory:', masterKey?: string) {
  const storage = new Storage(database, { masterKey })
  const engine = new WorkflowEngine(storage)
  let closed = false
  const close = () => {
    if (closed) return
    engine.dispose()
    storage.close()
    closed = true
  }
  cleanup.push(close)
  return { engine, storage, close }
}

function temporaryDatabase() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-recovery-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'workflows.sqlite')
}

const start = node('start', 'manual-trigger')
const fork = node('fork', 'parallel')
const end = node('end', 'end')
const edges = (...pairs: [string, string, string?, string?][]) => pairs.map((pair, i) => edge(String(i), ...pair))

describe('durable execution and terminal states', () => {
  it('ends immediately when a branch fails with another branch still queued', async () => {
    const { engine } = open()
    const saved = engine.saveWorkflow(
      workflow(
        [start, fork, node('bad', 'json'), node('other', 'delay', { ms: 50 })],
        edges(['start', 'fork'], ['fork', 'bad'], ['fork', 'other']),
        { maxConcurrency: 1, maxExecutionMs: 1000 },
      ),
    )
    const run = await engine.runWorkflow(saved.id, 'invalid')
    expect(run.state).toBe('FAILED')
    expect(run.nodes.map((n) => n.state)).toEqual(['SUCCESS', 'SUCCESS', 'FAILED', 'CANCELLED'])
    expect(run.error).toContain('Invalid JSON')
  })

  it('enforces a per-run timeout and emits the final durable log', async () => {
    const { engine, storage } = open()
    const saved = engine.saveWorkflow(
      workflow([start, node('slow', 'delay', { ms: 300 })], edges(['start', 'slow'])),
    )
    const logged: unknown[] = []
    engine.events.on('log.created', (event) => logged.push(event.payload))
    const run = await engine.runWorkflow(saved.id, null, { timeoutMs: 30 })
    expect(run).toMatchObject({ state: 'FAILED', timeoutMs: 30 })
    expect(run.nodes.at(-1)?.state).toBe('CANCELLED')
    expect(logged).toEqual(storage.listLogs(run.id))
  })

  it('restores queued priorities and limits actual running nodes across restart', async () => {
    const file = temporaryDatabase()
    const first = open(file)
    const saved = first.engine.saveWorkflow(
      workflow([start, node('work', 'delay', { ms: 10 })], edges(['start', 'work'])),
    )
    const queued = [-2, 10, 2, 1].map((priority) =>
      first.storage.createRun(saved.id, priority, {
        batchId: 'batch-priority',
        batchConcurrency: 1,
        priority,
      }),
    )
    first.close()
    const { engine, storage } = open(file)
    const order: number[] = []
    let peak = 0
    engine.events.on('run.updated', ({ payload }) => {
      if (payload.state === 'RUNNING') order.push(payload.priority)
      peak = Math.max(peak, storage.listRuns(['RUNNING']).length)
    })
    await engine.recoverRuns()
    expect(peak).toBe(1)
    expect(order).toEqual([10, 2, 1, -2])
    expect(queued.every((item) => storage.getRun(item.id)?.state === 'SUCCESS')).toBe(true)
  })

  it('supports pausing, resuming and cancelling jobs while they are queued', async () => {
    const { engine, storage } = open()
    const saved = engine.saveWorkflow(
      workflow([start, node('work', 'delay', { ms: 40 })], edges(['start', 'work'])),
    )
    const submit = () => engine.startRun(saved.id, null, { batchId: 'batch', batchConcurrency: 1 })
    const a = submit(),
      b = submit(),
      c = submit()
    const result = engine.waitForRun(c.id)
    expect(engine.pause(b.id).state).toBe('PAUSED')
    await engine.cancel(c.id)
    expect((await result).state).toBe('CANCELLED')
    await engine.waitForRun(a.id)
    expect(storage.getRun(b.id)?.state).toBe('PAUSED')
    expect((await engine.resumeRun(b.id)).state).toBe('SUCCESS')
  })

  it.each(['human-approval', 'wait'])(
    'recovers and consumes a %s decision after reopening SQLite',
    async (type) => {
      const file = temporaryDatabase()
      const first = open(file)
      const saved = first.engine.saveWorkflow(
        workflow(
          [start, node('gate', type, type === 'wait' ? { key: 'go' } : {}), end],
          edges(['start', 'gate'], ['gate', 'end', type === 'wait' ? 'default' : 'approved']),
        ),
      )
      const { id } = first.engine.startRun(saved.id, 17)
      await until(() => first.storage.getRun(id)?.state === 'WAITING')
      first.close()
      const { engine } = open(file)
      await engine.recoverRuns()
      await expect(engine.signal(id, 'wrong')).rejects.toMatchObject({ code: 'NODE_NOT_WAITING' })
      const result =
        type === 'wait' ? await engine.signal(id, 'go', false) : await engine.approve(id, 'gate', true)
      expect(result.state).toBe('SUCCESS')
      expect(result.nodes.map((n) => n.state)).toEqual(['SUCCESS', 'SUCCESS', 'SUCCESS'])
      expect(result.output).toMatchObject(
        type === 'wait' ? { input: 17, signal: false } : { input: 17, approval: { approved: true } },
      )
      await expect(engine.signal(id, 'go')).rejects.toMatchObject({ code: 'NODE_NOT_WAITING' })
      await expect(engine.approve(id, 'gate', true)).rejects.toMatchObject({ code: 'APPROVAL_NOT_WAITING' })
    },
  )

  it('cancels waiting nodes as well as their run', async () => {
    const { engine, storage } = open()
    const saved = engine.saveWorkflow(workflow([start, node('gate', 'wait')], edges(['start', 'gate'])))
    const { id } = engine.startRun(saved.id)
    await until(() => storage.getRun(id)?.state === 'WAITING')
    expect((await engine.cancel(id)).nodes.at(-1)).toMatchObject({ state: 'CANCELLED' })
  })

  it('records independent retry attempts with errors and timings', async () => {
    const { engine } = open()
    const bad = node(
      'bad',
      'json',
      {},
      { retry: { maxAttempts: 3, delayMs: 1, backoff: 'fixed' }, onError: 'error-branch' },
    )
    const saved = engine.saveWorkflow(
      workflow([start, bad, node('handle', 'error-handler')], edges(['start', 'bad'], ['bad', 'handle', 'error'])),
    )
    const result = await engine.runWorkflow(saved.id, 'invalid')
    const attempts = result.nodes.find((n) => n.nodeId === 'bad')?.attempts
    expect(result.state).toBe('SUCCESS')
    expect(attempts?.map((a) => a.attempt)).toEqual([1, 2, 3])
    expect(attempts?.every((a) => a.state === 'FAILED' && a.durationMs != null && a.finishedAt && a.error)).toBe(
      true,
    )
  })

  it('reuses successful sibling branches when restarting from a failed node', async () => {
    const { engine } = open()
    let calls = 0
    let fail = true
    engine.registry.register(customExecutor('counter', () => ({ output: ++calls })))
    engine.registry.register(
      customExecutor('fault', async ({ sleep }) => {
        await sleep(10)
        if (fail) throw new Error('temporary failure')
        return { output: 9 }
      }),
    )
    const saved = engine.saveWorkflow(
      workflow(
        [start, fork, node('counter', 'counter'), node('fault', 'fault'), node('join', 'join'), end],
        edges(
          ['start', 'fork'],
          ['fork', 'counter'],
          ['fork', 'fault'],
          ['counter', 'join'],
          ['fault', 'join'],
          ['join', 'end'],
        ),
      ),
    )
    const first = await engine.runWorkflow(saved.id)
    fail = false
    const result = await engine.waitForRun(engine.retryFrom(first.id, 'fault').id)
    expect(result.output).toEqual({ counter: 1, fault: 9 })
    expect(calls).toBe(1)
  })
})

describe('branch, loop and expression semantics', () => {
  it('only runs the selected event trigger branch', async () => {
    const { engine } = open()
    const saved = engine.saveWorkflow(
      workflow(
        [
          node('a', 'event-trigger', { event: 'a' }),
          node('b', 'event-trigger', { event: 'b' }),
          node('first', 'template', { template: 'A' }),
          node('second', 'template', { template: 'B' }),
          node('join', 'join'),
          end,
        ],
        edges(['a', 'first'], ['b', 'second'], ['first', 'join'], ['second', 'join'], ['join', 'end']),
      ),
    )
    const run = await engine.runWorkflow(saved.id, {}, { triggerNodeId: 'b' })
    expect(run.triggerNodeId).toBe('b')
    expect(run.output).toEqual({ second: 'B' })
    expect(run.nodes.find((n) => n.nodeId === 'first')?.state).toBe('SKIPPED')
  })

  it('waits for loop completion before joining a non-loop branch', async () => {
    const { engine } = open()
    const saved = engine.saveWorkflow(
      workflow(
        [
          start,
          fork,
          node('loop', 'loop'),
          node('body', 'template', { template: '{{input.item * 2}}' }),
          node('side', 'template', { template: 'ok' }),
          node('join', 'join'),
          end,
        ],
        edges(
          ['start', 'fork'],
          ['fork', 'loop'],
          ['fork', 'side'],
          ['loop', 'body', 'loop'],
          ['body', 'loop', 'default', 'next'],
          ['loop', 'join', 'done'],
          ['side', 'join'],
          ['join', 'end'],
        ),
      ),
    )
    const run = await engine.runWorkflow(saved.id, [1, 2, 3])
    expect(run.output).toMatchObject({ loop: { results: [2, 4, 6] }, side: 'ok' })
    expect(run.nodes.filter((n) => n.nodeId === 'join')).toHaveLength(1)
  })

  it('uses independent iteration counters for chained For nodes', async () => {
    const { engine } = open()
    const saved = engine.saveWorkflow(
      workflow(
        [
          start,
          node('f1', 'for', { count: 2 }),
          node('b1', 'template', { template: 'a' }),
          node('f2', 'for', { count: 2 }),
          node('b2', 'template', { template: 'b' }),
          end,
        ],
        edges(
          ['start', 'f1'],
          ['f1', 'b1', 'loop'],
          ['b1', 'f1', 'default', 'next'],
          ['f1', 'f2', 'done'],
          ['f2', 'b2', 'loop'],
          ['b2', 'f2', 'default', 'next'],
          ['f2', 'end', 'done'],
        ),
      ),
    )
    const run = await engine.runWorkflow(saved.id, {})
    for (const id of ['b1', 'b2'])
      expect(run.nodes.filter((n) => n.nodeId === id).map((n) => n.iteration)).toEqual([0, 1])
  })

  it('preserves quoted logical words and only keeps native types in single-expression templates', () => {
    const input = { name: 'Rock and Roll', first: 'Joe', last: 'Smith', count: 2 }
    expect(evaluateExpression('input.name == "Rock and Roll" AND NOT false', { input })).toBe(true)
    expect(renderTemplate('{{input.first}} {{input.last}}', { input })).toBe('Joe Smith')
    expect(renderTemplate('{{input.count}}', { input })).toBe(2)
  })

  it('uses raw execution data after restart and only exposes redacted values to observers', async () => {
    const file = temporaryDatabase()
    const masterKey = 'test-key-1234567890-test-key'
    const first = open(file, masterKey)
    const saved = first.engine.saveWorkflow(
      workflow(
        [
          start,
          node('check', 'if', {
            condition: 'input.passed === false AND input.passengerCount === 2 AND LENGTH(input.token) == 13',
          }),
          node('yes', 'end'),
          node('no', 'end'),
        ],
        edges(['start', 'check'], ['check', 'yes', 'true'], ['check', 'no', 'false']),
      ),
    )
    const run = first.storage.createRun(saved.id, { passed: false, passengerCount: 2, token: 'special-value' })
    const persisted = first.storage.db.prepare('SELECT * FROM workflow_runs').get()
    expect(JSON.stringify(persisted)).not.toContain('special-value')
    first.close()
    const { engine, storage } = open(file, masterKey)
    const events: unknown[] = []
    engine.events.on('event', (event) => events.push(event))
    await engine.recoverRuns()
    const result = storage.getRun(run.id)!
    expect(result.nodes.find((n) => n.nodeId === 'yes')?.state).toBe('SUCCESS')
    expect(result.output).toEqual({ passed: false, passengerCount: 2, token: '[REDACTED]' })
    expect(JSON.stringify([events, storage.listLogs(run.id), result])).not.toContain('special-value')
  })
})
