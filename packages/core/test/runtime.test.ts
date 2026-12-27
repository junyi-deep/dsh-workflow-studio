import { describe, expect, it } from 'vitest'
import { WorkflowEngine, createDefaultRegistry, Registry, Storage } from '../src/index.js'
import { customExecutor, edge, node, until, workflow } from './helpers.js'

function setup() {
  const storage = new Storage(':memory:')
  const registry = createDefaultRegistry()
  return { storage, registry, engine: new WorkflowEngine(storage, registry, { adapters: {} }) }
}

describe('WorkflowEngine', () => {
  it('runs a branched basic flow and persists node I/O and logs', async () => {
    const { storage, registry, engine } = setup()
    registry.register(customExecutor('double', ({ input }) => ({ output: { score: Number(input) * 2 } })))
    const saved = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node('double', 'double'),
          node('if', 'if', { condition: 'input.score >= 10' }),
          node('yes', 'end'),
          node('no', 'end'),
        ],
        [
          edge('a', 'start', 'double'),
          edge('b', 'double', 'if'),
          edge('c', 'if', 'yes', 'true'),
          edge('d', 'if', 'no', 'false'),
        ],
      ),
    )
    const run = await engine.runWorkflow(saved.id, 6)
    expect(run.state).toBe('SUCCESS')
    expect(run.output).toEqual({ score: 12 })
    expect(run.nodes.find((item) => item.nodeId === 'no')?.state).toBe('SKIPPED')
    expect(storage.listLogs(run.id).some((log) => log.message.includes('double'))).toBe(true)
    expect(run.nodes.find((item) => item.nodeId === 'double')?.input).toEqual({ value: 6, inputs: { start: 6 } })
    storage.close()
  })

  it('executes explicit loops and aggregates each body result', async () => {
    const { storage, registry, engine } = setup()
    registry.register(
      customExecutor('twice-item', ({ input }) => ({ output: Number((input as { item: number }).item) * 2 })),
    )
    const saved = engine.saveWorkflow(
      workflow(
        [node('start', 'manual-trigger'), node('loop', 'loop'), node('body', 'twice-item'), node('end', 'end')],
        [
          edge('a', 'start', 'loop'),
          edge('b', 'loop', 'body', 'loop'),
          edge('c', 'body', 'loop', 'default', 'next'),
          edge('d', 'loop', 'end', 'done'),
        ],
      ),
    )
    const run = await engine.runWorkflow(saved.id, [1, 2, 3, 4])
    expect(run.state).toBe('SUCCESS')
    expect(run.output).toMatchObject({ results: [2, 4, 6, 8], iterations: 4, done: true })
    expect(run.nodes.filter((item) => item.nodeId === 'body' && item.state === 'SUCCESS')).toHaveLength(4)
    storage.close()
  })

  it('retries failures and then executes the error branch', async () => {
    const { storage, registry, engine } = setup()
    let attempts = 0
    registry.register(
      customExecutor('flaky', () => {
        attempts++
        throw new Error(`failure-${attempts}`)
      }),
    )
    const saved = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node(
            'flaky',
            'flaky',
            {},
            { retry: { maxAttempts: 3, delayMs: 1, backoff: 'fixed' }, onError: 'error-branch' },
          ),
          node('error', 'error-handler'),
          node('end', 'end'),
        ],
        [edge('a', 'start', 'flaky'), edge('b', 'flaky', 'error', 'error'), edge('c', 'error', 'end')],
      ),
    )
    const run = await engine.runWorkflow(saved.id)
    expect(attempts).toBe(3)
    expect(run.state).toBe('SUCCESS')
    expect(run.nodes.find((item) => item.nodeId === 'flaky')).toMatchObject({ state: 'FAILED', attempt: 3 })
    expect(run.output).toMatchObject({ handled: true, error: { message: 'failure-3' } })
    storage.close()
  })

  it('times out nodes and enforces idempotency keys', async () => {
    const { storage, registry, engine } = setup()

    registry.register(
      customExecutor('slow', async ({ sleep }) => {
        await sleep(200)
        return { output: true }
      }),
    )
    const saved = engine.saveWorkflow(
      workflow(
        [node('start', 'manual-trigger'), node('slow', 'slow', {}, { timeoutMs: 20 })],
        [edge('a', 'start', 'slow')],
      ),
    )
    const [one, two] = await Promise.all([
      engine.runWorkflow(saved.id, null, { idempotencyKey: 'same' }),
      engine.runWorkflow(saved.id, null, { idempotencyKey: 'same' }),
    ])
    expect(one.id).toBe(two.id)
    expect(one.state).toBe('FAILED')
    expect(one.error).toContain('exceeded 20 ms')
    expect(storage.listRuns()).toHaveLength(1)
    storage.close()
  })

  it('runs a real subworkflow and maps its output', async () => {
    const { storage, registry, engine } = setup()
    registry.register(customExecutor('add-one', ({ input }) => ({ output: Number(input) + 1 })))
    const child = engine.saveWorkflow(
      workflow(
        [node('start', 'manual-trigger'), node('add', 'add-one'), node('end', 'end')],
        [edge('a', 'start', 'add'), edge('b', 'add', 'end')],
      ),
    )
    const parent = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node('child', 'subworkflow', { workflowId: child.id }),
          node('end', 'end'),
        ],
        [edge('a', 'start', 'child'), edge('b', 'child', 'end')],
      ),
    )
    const run = await engine.runWorkflow(parent.id, 41)
    expect(run.state).toBe('SUCCESS')
    expect(run.output).toBe(42)
    const childRun = storage.listRuns().find((item) => item.parentRunId === run.id)
    expect(childRun?.output).toBe(42)
    storage.close()
  })

  it('runs 20 isolated inputs with bounded batch concurrency', async () => {
    const { storage, registry, engine } = setup()
    let active = 0
    let peak = 0
    registry.register(
      customExecutor('observe', async ({ input, sleep }) => {
        active++
        peak = Math.max(peak, active)
        await sleep(10)
        active--
        return { output: Number(input) * 10 }
      }),
    )
    const saved = engine.saveWorkflow(
      workflow(
        [node('start', 'manual-trigger'), node('observe', 'observe'), node('end', 'end')],
        [edge('a', 'start', 'observe'), edge('b', 'observe', 'end')],
      ),
    )
    const runs = await engine.runBatch(
      Array.from({ length: 20 }, (_, index) => ({ workflowId: saved.id, input: index })),
      4,
    )
    expect(runs).toHaveLength(20)
    expect(runs.every((run) => run.state === 'SUCCESS')).toBe(true)
    expect(runs.map((run) => run.output)).toEqual(Array.from({ length: 20 }, (_, index) => index * 10))
    expect(peak).toBeLessThanOrEqual(4)
    expect(new Set(runs.map((run) => run.id)).size).toBe(20)
    storage.close()
  })

  it('cancels running work and aborts delays', async () => {
    const { storage, registry, engine } = setup()
    const saved = engine.saveWorkflow(
      workflow(
        [node('start', 'manual-trigger'), node('delay', 'delay', { ms: 5000 }, { timeoutMs: 6000 })],
        [edge('a', 'start', 'delay')],
      ),
    )
    const started = engine.startRun(saved.id)
    await until(
      () =>
        storage.getRun(started.id)?.nodes.some((item) => item.nodeId === 'delay' && item.state === 'RUNNING') ??
        false,
    )
    const run = await engine.cancel(started.id)
    expect(run.state).toBe('CANCELLED')
    expect(run.nodes.find((item) => item.nodeId === 'delay')?.state).toBe('CANCELLED')
    storage.close()
  })

  it('pauses and resumes without losing queued work', async () => {
    const { storage, registry, engine } = setup()
    const saved = engine.saveWorkflow(
      workflow(
        [node('start', 'manual-trigger'), node('delay', 'delay', { ms: 30 }), node('end', 'end')],
        [edge('a', 'start', 'delay'), edge('b', 'delay', 'end')],
      ),
    )
    const started = engine.startRun(saved.id)
    engine.pause(started.id)
    expect(storage.getRun(started.id)?.state).toBe('PAUSED')
    const run = await engine.resumeRun(started.id)
    expect(run.state).toBe('SUCCESS')
    storage.close()
  })

  it('recovers a persisted run without repeating successful nodes', async () => {
    const storage = new Storage(':memory:')
    const registry = createDefaultRegistry()
    let firstCalls = 0
    let secondCalls = 0
    registry.register(
      customExecutor('first', () => {
        firstCalls++
        return { output: 'first-output' }
      }),
    )
    registry.register(
      customExecutor('second', ({ input }) => {
        secondCalls++
        return { output: `${input}-second` }
      }),
    )
    const engine = new WorkflowEngine(storage, registry)
    const saved = engine.saveWorkflow(
      workflow(
        [node('start', 'manual-trigger'), node('first', 'first'), node('second', 'second'), node('end', 'end')],
        [edge('a', 'start', 'first'), edge('b', 'first', 'second'), edge('c', 'second', 'end')],
      ),
    )
    const crashed = storage.createRun(saved.id)
    storage.updateRun(crashed.id, { state: 'RUNNING', startedAt: new Date().toISOString() })
    const start = storage.createNodeRun(crashed.id, saved.definition.nodes[0]!, '0', 0, null, {})
    storage.updateNodeRun(start.id, { state: 'SUCCESS', output: null, branches: ['default'] })
    const first = storage.createNodeRun(crashed.id, saved.definition.nodes[1]!, '0', 0, null, { start: null })
    storage.updateNodeRun(first.id, { state: 'SUCCESS', output: 'first-output', branches: ['default'] })
    const second = storage.createNodeRun(crashed.id, saved.definition.nodes[2]!, '0', 0, 'first-output', {
      first: 'first-output',
    })
    storage.updateNodeRun(second.id, { state: 'RUNNING', startedAt: new Date().toISOString() })
    const recovered = await new WorkflowEngine(storage, registry).resumeRun(crashed.id)
    expect(recovered.state).toBe('SUCCESS')
    expect(recovered.output).toBe('first-output-second')
    expect(firstCalls).toBe(0)
    expect(secondCalls).toBe(1)
    storage.close()
  })

  it('resumes from a failed node with reused upstream outputs and a pinned version', async () => {
    const { storage, registry, engine } = setup()
    let upstreamCalls = 0
    let flakyCalls = 0
    let downstreamCalls = 0
    registry.register(
      customExecutor('upstream', () => {
        upstreamCalls++
        return { output: 'reused' }
      }),
    )
    registry.register(
      customExecutor('flaky-once', ({ input }) => {
        flakyCalls++
        if (flakyCalls === 1) throw new Error('temporary failure')
        return { output: `${input}-fixed` }
      }),
    )
    registry.register(
      customExecutor('downstream', ({ input }) => {
        downstreamCalls++
        return { output: `${input}-done` }
      }),
    )
    const saved = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node('upstream', 'upstream'),
          node('flaky', 'flaky-once'),
          node('downstream', 'downstream'),
          node('end', 'end'),
        ],
        [
          edge('a', 'start', 'upstream'),
          edge('b', 'upstream', 'flaky'),
          edge('c', 'flaky', 'downstream'),
          edge('d', 'downstream', 'end'),
        ],
      ),
    )
    const failed = await engine.runWorkflow(saved.id, 'original')
    expect(failed.state).toBe('FAILED')
    const resumed = engine.retryFrom(failed.id, 'flaky')
    expect(resumed.id).not.toBe(failed.id)
    expect(resumed.workflowVersion).toBe(failed.workflowVersion)
    const result = await engine.waitForRun(resumed.id)
    expect(result.state).toBe('SUCCESS')
    expect(result.output).toBe('reused-fixed-done')
    expect(upstreamCalls).toBe(1)
    expect(flakyCalls).toBe(2)
    expect(downstreamCalls).toBe(1)
    expect(result.nodes.find((item) => item.nodeId === 'upstream')?.input).toEqual(
      failed.nodes.find((item) => item.nodeId === 'upstream')?.input,
    )
    expect(() => engine.retryFrom(failed.id, 'upstream')).toThrow('no failed execution')
    storage.close()
  })

  it('pins the starting workflow version', async () => {
    const { storage, registry, engine } = setup()
    registry.register(customExecutor('value', ({ node }) => ({ output: node.config.value })))
    const initial = workflow(
      [
        node('start', 'manual-trigger'),
        node('value', 'value', { value: 'old' }),
        node('delay', 'delay', { ms: 30 }),
        node('end', 'end'),
      ],
      [edge('a', 'start', 'value'), edge('b', 'value', 'delay'), edge('c', 'delay', 'end')],
    )
    const saved = engine.saveWorkflow(initial)
    const started = engine.startRun(saved.id)
    engine.updateWorkflow(
      saved.id,
      workflow(
        [node('start', 'manual-trigger'), node('value', 'value', { value: 'new' }), node('end', 'end')],
        [edge('a', 'start', 'value'), edge('b', 'value', 'end')],
      ),
    )
    const run = await engine.waitForRun(started.id)
    expect(run.workflowVersion).toBe(1)
    expect(run.output).toBe('old')
    storage.close()
  })
})
