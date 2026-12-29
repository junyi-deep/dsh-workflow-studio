import { describe, expect, it } from 'vitest'
import { WorkflowEngine, Storage, validateWorkflow } from '../src/index.js'
import { node, edge, workflow, until } from './helpers.js'
import type { DataField, WorkflowNode } from '@dsh-workflow/shared'

const chain = (...nodes: WorkflowNode[]) =>
  workflow(
    nodes,
    nodes.slice(1).map((n, i) => edge('e' + i, nodes[i].id, n.id)),
  )
const start = node('start', 'manual-trigger')
const done = node('done', 'end')
function fixture() {
  const storage = new Storage(':memory:')
  const engine = new WorkflowEngine(storage)
  return { storage, engine }
}
function sample() {
  const def = chain(
    start,
    node(
      'read-2',
      'template',
      { template: '{{input}}' },
      {
        bindings: {
          inputs: [
            {
              name: 'user',
              type: 'object',
              fields: [
                { name: 'name', type: 'string', required: true, value: '{{input.name}}' },
                { name: 'total', type: 'number', value: '{{input.quantity * env.cost}}' },
              ],
            },
            { name: 'items', type: 'array', value: '{{input.tags}}' },
          ],
          outputs: [
            {
              name: 'profile',
              type: 'object',
              fields: [
                { name: 'amount', type: 'number', value: '{{output.user.total}}', assign: 'balance' },
                { name: 'name', type: 'string', value: '{{input.user.name}}' },
              ],
            },
            { name: 'tags', type: 'array', value: '{{output.items}}' },
          ],
        },
      },
    ),
    node('middle', 'template', { template: '{{input.profile.amount}}' }),
    node('summary', 'template', {
      template:
        '{{nodes["read-2"].profile.name}} · {{read-2.tags[0]}} · {{env.balance}} · {{start.name}} · {{run.quantity}} · {{input}}',
    }),
    done,
  )
  def.settings.variables = [
    { name: 'balance', type: 'number', value: '0' },
    { name: 'cost', type: 'number', required: true, value: '2' },
  ]
  return def
}
const input = { name: '上海仓', tags: ['加急'], quantity: 4 }
describe('workflow field bindings', () => {
  it('projects nested fields and typed arrays, resolves indirect ancestors and isolates concurrent overrides', async () => {
    const { storage, engine } = fixture()
    const record = engine.saveWorkflow(sample())
    const runs = await Promise.all([
      engine.runWorkflow(record.id, input),
      engine.runWorkflow(record.id, { $input: input, $env: { cost: 9 } }),
    ])
    expect(runs.map((r) => r.state)).toEqual(['SUCCESS', 'SUCCESS'])
    expect(runs[0].nodes[1].input).toMatchObject({
      value: { user: { name: '上海仓', total: 8 }, items: ['加急'] },
    })
    expect(runs[0].nodes[1].output).toEqual({ profile: { name: '上海仓', amount: 8 }, tags: ['加急'] })
    expect(runs.map((r) => r.output)).toEqual([
      '上海仓 · 加急 · 8 · 上海仓 · 4 · 8',
      '上海仓 · 加急 · 36 · 上海仓 · 4 · 36',
    ])
    storage.close()
  })
  it('rejects unconnected, future, self, dynamic and undeclared references even in nested templates', () => {
    for (const ref of [
      'nodes.done',
      'done.name',
      'nodes["other"].x',
      'nodes[input.name]',
      'nodes.middle',
      'env.none',
      'nodes["read-2"].profile.missing',
    ]) {
      const def = sample()
      def.nodes[2].config.template = { data: ['{{' + ref + '}}'] }
      def.nodes.push(node('fork', 'parallel'), node('other', 'template', { template: 'x' }))
      def.edges[0].source = 'fork'
      def.edges.push(edge('entry', 'start', 'fork'), edge('branch', 'fork', 'other'))
      expect(validateWorkflow(def).errors, ref).toEqual([
        expect.objectContaining({ nodeId: 'middle', code: 'INVALID_BINDING' }),
      ])
    }
  })
  it('validates required fields, defaults, duplicate assignment, literal secrets and read-only variable names', async () => {
    const { engine, storage } = fixture()
    const def = sample()
    delete def.settings.variables![1].value
    const id = engine.saveWorkflow(def).id
    const missing = await engine.runWorkflow(id, input)
    expect(missing.state).toBe('FAILED')
    expect(missing.error).toContain('env.cost')
    expect((await engine.runWorkflow(id, { $input: input, $env: { cost: 0 } })).state).toBe('SUCCESS')
    expect((await engine.runWorkflow(id, { $input: input, $env: { cost: '3' } })).error).toContain('数值')
    const blank = await engine.runWorkflow(id, { $input: { ...input, name: ' ' }, $env: { cost: 1 } })
    expect(blank.error).toContain('输入.user.name')
    for (const name of ['constructor', '__proto__', 'prototype', 'password', 'a.b', 'cost']) {
      const bad = structuredClone(def)
      bad.settings.variables!.push({ name, type: 'string', value: 'abc' })
      expect(validateWorkflow(bad).valid, name).toBe(false)
    }
    def.nodes[1].bindings!.outputs!.push({ name: 'second', type: 'number', assign: 'balance' })
    expect(validateWorkflow(def).valid).toBe(false)
    storage.close()
  })
  it('allows a free object and a whole-value array to feed an array port', async () => {
    const { engine, storage } = fixture()
    const f = chain(
      start,
      node(
        'source',
        'template',
        { template: '{{input}}' },
        { bindings: { outputs: [{ name: 'data', type: 'record', value: '{{output}}' }] } },
      ),
      node(
        'map',
        'map',
        { expression: 'item * 2' },
        { bindings: { inputs: [{ name: '$', type: 'array', value: '{{nodes.source.data.details.list}}' }] } },
      ),
      done,
    )
    const run = await engine.runWorkflow(engine.saveWorkflow(f).id, { details: { list: [3, 5] } })
    expect(run.output).toEqual([6, 10])
    storage.close()
  })
  it('does not expose a skipped branch or commit its variable', async () => {
    const { engine, storage } = fixture()
    const outputs: DataField[] = [{ name: '$', type: 'string', assign: 'tag' }]
    const def = workflow(
      [
        start,
        node('if', 'if', { condition: 'input.ok' }),
        node('yes', 'template', { template: 'YES' }, { bindings: { outputs } }),
        node('no', 'template', { template: 'NO' }, { bindings: { outputs } }),
        node('merge', 'template', { template: '{{env.tag}}/{{nodes.yes}}/{{nodes.no}}' }),
        done,
      ],
      [
        edge('1', 'start', 'if'),
        edge('2', 'if', 'yes', 'true'),
        edge('3', 'if', 'no', 'false'),
        edge('4', 'yes', 'merge'),
        edge('5', 'no', 'merge'),
        edge('6', 'merge', 'done'),
      ],
      { variables: [{ name: 'tag', type: 'string' }] },
    )
    const id = engine.saveWorkflow(def).id
    expect((await engine.runWorkflow(id, { ok: false })).output).toBe('NO//NO')
    expect((await engine.runWorkflow(id, { ok: true })).output).toBe('YES/YES/')
    storage.close()
  })
  it('rebuilds variables from committed outputs after a paused process restarts', async () => {
    const { engine, storage } = fixture()
    const def = sample()
    def.nodes[2] = node('middle', 'wait', { key: 'release' })
    def.nodes[3].config.template = '{{env.balance}}/{{nodes["read-2"].profile.amount}}'
    const id = engine.startRun(engine.saveWorkflow(def).id, input).id
    await until(() => storage.getRun(id)?.state === 'WAITING')
    engine.dispose()
    const restarted = new WorkflowEngine(storage)
    const result = await restarted.signal(id, 'release')
    expect(result.state).toBe('SUCCESS')
    expect(result.output).toBe('8/8')
    storage.close()
  })
  it('retains loop state separately from the projected data and only maps the initial port', async () => {
    const { storage, engine } = fixture()
    const def = workflow(
      [
        start,
        node(
          'each',
          'loop',
          {},
          {
            bindings: {
              inputs: [{ name: '$', type: 'array', value: '{{input.items}}' }],
              outputs: [
                { name: 'n', type: 'number', value: '{{output.item}}' },
                { name: 'list', type: 'array', value: '{{output.results}}' },
              ],
            },
          },
        ),
        node('double', 'template', { template: '{{input.n * 2}}' }),
        done,
      ],
      [
        edge('a', 'start', 'each'),
        edge('b', 'each', 'double', 'loop'),
        edge('c', 'double', 'each', 'default', 'next'),
        edge('d', 'each', 'done', 'done'),
      ],
    )
    const run = await engine.runWorkflow(engine.saveWorkflow(def).id, { items: [3, 8] })
    expect(run.output, run.error ?? undefined).toEqual({ list: [6, 16] })
    storage.close()
  })
  it('keeps loop source and its array adapter distinct', async () => {
    const { storage, engine } = fixture()
    const def = workflow(
      [
        start,
        node('each', 'loop'),
        node('double', 'map', { expression: 'item + nodes.each.item + each.index' }),
        done,
      ],
      [
        edge('a', 'start', 'each'),
        edge('b', 'each', 'double', 'loop'),
        edge('c', 'double', 'each', 'default', 'next'),
        edge('d', 'each', 'done', 'done'),
      ],
    )
    const run = await engine.runWorkflow(engine.saveWorkflow(def).id, [3, 8])
    expect(run.output, run.error ?? undefined).toMatchObject({ results: [[6], [17]] })
    storage.close()
  })
  it('remembers conditional edge decisions across a later variable update and restart', async () => {
    const { storage, engine } = fixture()
    const def = chain(
      start,
      node('read', 'template', { template: '{{input.id}}' }),
      node(
        'modify',
        'template',
        { template: '{{false}}' },
        { bindings: { outputs: [{ name: '$', type: 'boolean', assign: 'allow' }] } },
      ),
      node('pause', 'wait', { key: 'ready' }),
      node('summary', 'template', { template: '{{nodes.read}} / {{env.allow}}' }),
      done,
    )
    def.settings.variables = [{ name: 'allow', type: 'boolean', value: 'true' }]
    def.edges[1].condition = 'nodes.done'
    expect(validateWorkflow(def).valid).toBe(false)
    def.edges[1].condition = 'env.allow && nodes.read == start.id'
    const id = engine.startRun(engine.saveWorkflow(def).id, { id: 'A17' }).id
    await until(() => storage.getRun(id)?.state === 'WAITING')
    engine.dispose()
    const fresh = new WorkflowEngine(storage)
    const result = await fresh.signal(id, 'ready')
    expect(result.output).toBe('A17 / false')
    storage.close()
  })
  it('first join never reveals later arrivals even after resuming', async () => {
    const { storage, engine } = fixture()
    const def = workflow(
      [
        start,
        node('fork', 'parallel'),
        node('slow', 'delay', { ms: 40 }),
        node('fast', 'template', { template: 'first' }),
        node('combine', 'join', { mode: 'first' }),
        node('pause', 'wait', { key: 'ready' }),
        node('summary', 'template', { template: '{{fast}} / {{slow}}' }),
        done,
      ],
      [
        edge('entry', 'start', 'fork'),
        edge('a', 'fork', 'slow'),
        edge('b', 'fork', 'fast'),
        edge('c', 'slow', 'combine'),
        edge('d', 'fast', 'combine'),
        edge('e', 'combine', 'pause'),
        edge('f', 'pause', 'summary'),
        edge('g', 'summary', 'done'),
      ],
    )
    const id = engine.startRun(engine.saveWorkflow(def).id, 'later').id
    await until(() => storage.getRun(id)?.state === 'WAITING')
    engine.dispose()
    const fresh = new WorkflowEngine(storage)
    const result = await fresh.signal(id, 'ready')
    expect(result.output).toBe('first / ')
    storage.close()
  })
  it('rejects nested literal passwords even in a dynamic object', () => {
    const def = sample()
    def.settings.variables = [
      ...(def.settings.variables ?? []),
      { name: 'data', type: 'record', value: '{"user":{"password":"unsafe"}}' },
    ]
    expect(validateWorkflow(def).errors.some((e) => e.code === 'ENVIRONMENT')).toBe(true)
  })
})
