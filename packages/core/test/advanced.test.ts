import { describe, expect, it } from 'vitest'
import { tmpdir } from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  WorkflowEngine,
  createDefaultRegistry,
  Storage,
  validateWorkflow,
  type ModelAdapter,
} from '../src/index.js'
import { customExecutor, edge, node, until, workflow } from './helpers.js'

function setup() {
  const storage = new Storage(':memory:')
  const registry = createDefaultRegistry()
  const engine = new WorkflowEngine(storage, registry)
  return { storage, registry, engine }
}

describe('advanced controls', () => {
  it('runs For and While loops with iteration limits', async () => {
    const { storage, registry, engine } = setup()
    registry.register(customExecutor('body', ({ input }) => ({ output: input })))
    for (const [type, config] of [
      ['for', { count: 3 }],
      ['while', { condition: 'iteration < 3' }],
    ] as const) {
      const saved = engine.saveWorkflow(
        workflow(
          [node('start', 'manual-trigger'), node('loop', type, config), node('body', 'body'), node('end', 'end')],
          [
            edge('a', 'start', 'loop'),
            edge('b', 'loop', 'body', 'loop'),
            edge('c', 'body', 'loop', 'default', 'next'),
            edge('d', 'loop', 'end', 'done'),
          ],
        ),
      )
      const run = await engine.runWorkflow(saved.id)
      expect(run.state).toBe('SUCCESS')
      expect(run.nodes.filter((item) => item.nodeId === 'body' && item.state === 'SUCCESS')).toHaveLength(3)
    }
    const unlimited = engine.saveWorkflow(
      workflow(
        [node('start', 'manual-trigger'), node('loop', 'while', { condition: 'true' }), node('body', 'body')],
        [
          edge('a', 'start', 'loop'),
          edge('b', 'loop', 'body', 'loop'),
          edge('c', 'body', 'loop', 'default', 'next'),
        ],
        { maxLoopIterations: 3 },
      ),
    )
    const failed = await engine.runWorkflow(unlimited.id)
    expect(failed.state).toBe('FAILED')
    expect(failed.error).toContain('exceeded 3 iterations')
    storage.close()
  })

  it('runs parallel branches and joins their actual outputs', async () => {
    const { storage, registry, engine } = setup()
    let active = 0
    let peak = 0
    const branch = (type: string) =>
      customExecutor(type, async ({ sleep }) => {
        active++
        peak = Math.max(active, peak)
        await sleep(20)
        active--
        return { output: type }
      })
    registry.register(branch('left')).register(branch('right'))
    const saved = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node('parallel', 'parallel'),
          node('left', 'left'),
          node('right', 'right'),
          node('join', 'join'),
          node('end', 'end'),
        ],
        [
          edge('a', 'start', 'parallel'),
          edge('b1', 'parallel', 'left'),
          edge('b2', 'parallel', 'right'),
          edge('c1', 'left', 'join'),
          edge('c2', 'right', 'join'),
          edge('d', 'join', 'end'),
        ],
        { maxConcurrency: 2 },
      ),
    )
    const run = await engine.runWorkflow(saved.id)
    expect(run.state).toBe('SUCCESS')
    expect(run.output).toEqual({ left: 'left', right: 'right' })
    expect(peak).toBe(2)
    storage.close()
  })

  it('waits for and persists a human approval decision', async () => {
    const { storage, engine } = setup()
    const saved = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node('approval', 'human-approval'),
          node('approved', 'end'),
          node('rejected', 'end'),
        ],
        [
          edge('a', 'start', 'approval'),
          edge('b', 'approval', 'approved', 'approved'),
          edge('c', 'approval', 'rejected', 'rejected'),
        ],
      ),
    )
    const started = engine.startRun(saved.id, { amount: 100 })
    await until(() => storage.getRun(started.id)?.state === 'WAITING')
    const run = await engine.approve(started.id, 'approval', true, 'looks good')
    expect(run.state).toBe('SUCCESS')
    expect(run.output).toMatchObject({ approval: { approved: true, comment: 'looks good' } })
    expect(storage.getArtifact(run.id, `approval:0:approval`)).toMatchObject({ approved: true })
    storage.close()
  })

  it('fails cleanly when an unavailable adapter node is executed', async () => {
    const { storage, engine } = setup()
    const saved = engine.saveWorkflow(
      workflow(
        [node('start', 'manual-trigger'), node('model', 'model', { model: 'not-hardcoded' })],
        [edge('a', 'start', 'model')],
      ),
    )
    const run = await engine.runWorkflow(saved.id)
    expect(run.state).toBe('FAILED')
    expect(run.error).toContain('ModelAdapter')
    storage.close()
  })

  it('uses an explicitly injected model port', async () => {
    const storage = new Storage(':memory:')
    let called = false
    const model: ModelAdapter = {
      async generate({ input }) {
        called = true
        return { output: { echo: input.userPrompt }, tokens: 3 }
      },
    }
    const registry = createDefaultRegistry({ adapters: { model } })
    const engine = new WorkflowEngine(storage, registry)
    const saved = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node('model', 'model', { model: 'configured-by-caller', userPrompt: '{{input}}', outputFormat: 'json' }),
        ],
        [edge('a', 'start', 'model')],
      ),
    )
    const run = await engine.runWorkflow(saved.id, 'hello')
    expect(run.state).toBe('SUCCESS')
    expect(run.output).toEqual({ echo: 'hello' })
    expect(run.nodes.find((item) => item.nodeId === 'model')?.tokens).toBe(3)
    expect(called).toBe(true)
    storage.close()
  })
})

describe('data and schema persistence', () => {
  it.each(['wasm', 'native', 'off', 'retired'])('migrates saved execution mode %s safely', async (mode) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'studio-mode-'))
    const file = path.join(dir, 'settings.db')
    try {
      const previous = new Storage(file)
      previous.db.exec(`DELETE FROM schema_migrations WHERE version = 8;
        DROP TABLE workflow_code_settings;
        CREATE TABLE workflow_code_settings(singleton INTEGER PRIMARY KEY, mode TEXT NOT NULL);`)
      previous.db.prepare('INSERT INTO workflow_code_settings VALUES (1, ?)').run(mode)
      previous.close()
      const current = new Storage(file)
      try {
        expect(current.db.prepare('SELECT mode FROM workflow_code_settings').get()?.mode).toBe(
          mode === 'retired' ? 'off' : mode,
        )
        expect(() => current.db.exec("UPDATE workflow_code_settings SET mode = 'retired'")).toThrow()
      } finally {
        current.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('creates every required migration table', () => {
    const storage = new Storage(':memory:')
    const tables = storage.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name)
    for (const table of [
      'workflows',
      'workflow_versions',
      'workflow_runs',
      'node_runs',
      'execution_logs',
      'workflow_schedules',
      'workflow_triggers',
      'credentials',
      'execution_artifacts',
      'schema_migrations',
    ])
      expect(tables).toContain(table)
    storage.close()
  })

  it('executes JSON, CSV, template and confined SQLite nodes', async () => {
    const dataDirectory = await mkdtemp(path.join(tmpdir(), 'dsh-data-'))
    const storage = new Storage(':memory:')
    const registry = createDefaultRegistry({ dataDirectory })
    const engine = new WorkflowEngine(storage, registry)
    const saved = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node('csv', 'csv'),
          node('map', 'map', { expression: 'Number(item.value)' }),
          node('template', 'template', { template: 'total={{input.length}}' }),
          node('json', 'json', { operation: 'stringify' }),
          node('end', 'end'),
        ],
        [
          edge('a', 'start', 'csv'),
          edge('b', 'csv', 'map'),
          edge('c', 'map', 'template'),
          edge('d', 'template', 'json'),
          edge('e', 'json', 'end'),
        ],
      ),
    )
    const run = await engine.runWorkflow(saved.id, 'name,value\na,1\nb,2')
    expect(run.state).toBe('SUCCESS')
    expect(run.output).toBe('"total=2"')

    const db = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node('sqlite', 'sqlite', { path: 'test.db', query: 'CREATE TABLE items(value INTEGER)', write: true }),
        ],
        [edge('a', 'start', 'sqlite')],
      ),
    )
    const dbRun = await engine.runWorkflow(db.id)
    expect(dbRun.state).toBe('SUCCESS')
    const traversal = engine.saveWorkflow(
      workflow(
        [node('start', 'manual-trigger'), node('sqlite', 'sqlite', { path: '../outside.db', query: 'SELECT 1' })],
        [edge('a', 'start', 'sqlite')],
      ),
    )
    expect((await engine.runWorkflow(traversal.id)).state).toBe('FAILED')
    storage.close()
  })

  it('renders SQLite parameters on writes and reads without interpolating SQL text', async () => {
    const dataDirectory = await mkdtemp(path.join(tmpdir(), 'dsh-sqlite-'))
    const storage = new Storage(':memory:')
    const engine = new WorkflowEngine(storage, undefined, { dataDirectory })
    try {
      const saved = engine.saveWorkflow(
        workflow(
          [
            node('start', 'manual-trigger'),
            node('create', 'sqlite', {
              path: 'orders.db',
              query: 'CREATE TABLE orders (sku TEXT, units INTEGER, note TEXT)',
              write: true,
            }),
            node('insert', 'sqlite', {
              path: 'orders.db',
              query: 'INSERT INTO orders VALUES (?, ?, ?)',
              parameters: ['{{start.sku}}', '{{start.units}}', null],
              write: true,
            }),
            node('select', 'sqlite', {
              path: 'orders.db',
              query: "SELECT *, '{{input.changes}}' AS literal FROM orders WHERE sku = ? AND units = ?",
              parameters: ['{{run.sku}}', '{{input.changes * 3}}'],
            }),
          ],
          [edge('a', 'start', 'create'), edge('b', 'create', 'insert'), edge('c', 'insert', 'select')],
        ),
      )
      const sku = "O'Neil-上海"
      const run = await engine.runWorkflow(saved.id, { sku, units: 3 })
      expect(run.state).toBe('SUCCESS')
      expect(run.output).toEqual([{ sku, units: 3, note: null, literal: '{{input.changes}}' }])
    } finally {
      engine.dispose()
      storage.close()
      await rm(dataDirectory, { recursive: true, force: true })
    }
  })

  it('validates port types and unknown nodes as structured issues', () => {
    const registry = createDefaultRegistry()
    const mismatch = workflow(
      [node('start', 'manual-trigger'), node('custom', 'not-registered')],
      [edge('a', 'start', 'custom')],
    )
    const result = validateWorkflow(mismatch, registry)
    expect(result.valid).toBe(false)
    expect(result.errors.map((error) => error.code)).toContain('UNKNOWN_NODE_TYPE')
  })

  it('rejects SSRF in an actual HTTP node execution', async () => {
    const { storage, engine } = setup()
    const saved = engine.saveWorkflow(
      workflow(
        [node('start', 'manual-trigger'), node('http', 'http', { url: 'http://127.0.0.1:8080/admin' })],
        [edge('a', 'start', 'http')],
      ),
    )
    const run = await engine.runWorkflow(saved.id)
    expect(run.state).toBe('FAILED')
    expect(run.nodes.find((item) => item.nodeId === 'http')?.output).toMatchObject({ code: 'SSRF_BLOCKED' })
    storage.close()
  })
})
