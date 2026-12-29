import { describe, expect, it } from 'vitest'
import { createDefaultRegistry, Storage, validateWorkflow, WorkflowEngine } from '../src/index.js'
import { edge, node, workflow } from './helpers.js'

const registry = createDefaultRegistry()
const start = node('start', 'manual-trigger')
const left = node('left', 'end')
const right = node('right', 'end')
const conflict = { code: 'MULTIPLE_DOWNSTREAM', nodeId: 'source', edgeId: 'second' }

describe('outgoing workflow connections', () => {
  it.each(['template', 'delay', 'join', 'ai-decision', 'browser-script'])(
    'rejects implicit fan-out from %s, including conditional edges and an explicit default handle',
    (type) => {
      const definition = workflow(
        [start, node('source', type), left, right],
        [
          edge('entry', 'start', 'source'),
          { ...edge('first', 'source', 'left'), condition: 'input.ok' },
          { ...edge('second', 'source', 'right', 'default'), condition: '!input.ok' },
        ],
      )
      for (const catalog of [undefined, registry]) {
        const result = validateWorkflow(definition, catalog)
        expect(result.valid).toBe(false)
        expect(result.errors).toContainEqual(expect.objectContaining(conflict))
      }
    },
  )

  it('also rejects duplicate trigger edges and accepts an explicit parallel split followed by a join', () => {
    const duplicate = workflow([start, left], [edge('a', 'start', 'left'), edge('b', 'start', 'left')])
    expect(validateWorkflow(duplicate, registry).errors).toContainEqual(
      expect.objectContaining({ code: 'MULTIPLE_DOWNSTREAM', nodeId: 'start', edgeId: 'b' }),
    )
    const parallel = workflow(
      [start, node('fork', 'parallel'), node('a', 'delay'), node('b', 'delay'), node('join', 'join'), left],
      [
        edge('entry', 'start', 'fork'),
        edge('first', 'fork', 'a'),
        edge('second', 'fork', 'b', 'default'),
        edge('a-join', 'a', 'join'),
        edge('b-join', 'b', 'join'),
        edge('exit', 'join', 'left'),
      ],
    )
    expect(validateWorkflow(parallel, registry).errors).toEqual([])
  })

  it.each([
    { type: 'if', config: { condition: 'input.ok' }, first: 'true', second: 'false' },
    { type: 'human-approval', config: {}, first: 'approved', second: 'rejected' },
    { type: 'switch', config: { cases: [{ value: 1 }] }, first: 'case0', second: 'default' },
  ])(
    'allows one edge per $type outlet, not multiple edges from the same outlet',
    ({ type, config, first, second }) => {
      const definition = workflow(
        [start, node('source', type, config), left, right],
        [
          edge('entry', 'start', 'source'),
          edge('first', 'source', 'left', first),
          edge('second', 'source', 'right', second),
        ],
      )
      expect(validateWorkflow(definition, registry).errors).toEqual([])
      definition.edges[2].sourceHandle = first
      expect(validateWorkflow(definition, registry).errors).toContainEqual(expect.objectContaining(conflict))
    },
  )

  it.each(['loop', 'for', 'while'])(
    'limits %s loop and done outlets independently, including the return path',
    (type) => {
      const definition = workflow(
        [start, node('source', type, { count: 1, condition: 'iteration < 1' }), node('body', 'template'), left],
        [
          edge('entry', 'start', 'source'),
          edge('first', 'source', 'body', 'loop'),
          edge('back', 'body', 'source', 'default', 'next'),
          edge('exit', 'source', 'left', 'done'),
        ],
      )
      expect(validateWorkflow(definition, registry).errors).toEqual([])
      definition.nodes.push(right)
      for (const handle of ['loop', 'done']) {
        definition.edges.push(edge('second', 'source', 'right', handle))
        expect(validateWorkflow(definition, registry).errors).toContainEqual(expect.objectContaining(conflict))
        definition.edges.pop()
      }
      definition.edges.push(edge('extra', 'body', 'right'))
      expect(validateWorkflow(definition, registry).errors).toContainEqual(
        expect.objectContaining({ code: 'MULTIPLE_DOWNSTREAM', nodeId: 'body', edgeId: 'extra' }),
      )
    },
  )

  it.each(['json', 'parallel'])('allows exactly one independent error branch on %s', (type) => {
    const definition = workflow(
      [start, node('source', type, {}, { onError: 'error-branch' }), left, right],
      [
        edge('entry', 'start', 'source'),
        edge('normal', 'source', 'left'),
        edge('first', 'source', 'right', 'error'),
      ],
    )
    expect(validateWorkflow(definition, registry).errors).toEqual([])
    definition.nodes.push(node('other', 'end'))
    definition.edges.push(edge('second', 'source', 'other', 'error'))
    expect(validateWorkflow(definition, registry).errors).toContainEqual(expect.objectContaining(conflict))
  })

  it('routes named and positional switch branches and rejects unconfigured handles', async () => {
    const definition = workflow(
      [
        start,
        node('source', 'switch', { cases: [{ value: 'A', branch: 'urgent' }, { value: 'B' }] }),
        left,
        right,
        node('fallback', 'end'),
      ],
      [
        edge('entry', 'start', 'source'),
        edge('first', 'source', 'left', 'urgent'),
        edge('second', 'source', 'right', 'case1'),
        edge('fallback', 'source', 'fallback'),
      ],
    )
    const storage = new Storage(':memory:')
    const engine = new WorkflowEngine(storage)
    try {
      const saved = engine.saveWorkflow(definition)
      for (const [value, target] of [
        ['A', 'left'],
        ['B', 'right'],
        ['C', 'fallback'],
      ]) {
        const run = await engine.runWorkflow(saved.id, value)
        expect(run.state).toBe('SUCCESS')
        expect(
          run.nodes.filter((n) => n.nodeType === 'end' && n.state === 'SUCCESS').map((n) => n.nodeId),
        ).toEqual([target])
      }
      for (const handle of ['case0', 'case2', 'missing']) {
        definition.edges[1].sourceHandle = handle
        expect(validateWorkflow(definition, registry).valid, handle).toBe(false)
      }
    } finally {
      engine.dispose()
      storage.close()
    }
  })

  it.each(['default', 'error', 'case1', 'urgent'])('rejects reserved or repeated switch branch %s', (branch) => {
    const cases = [
      { value: 'A', branch },
      { value: 'B', ...(branch === 'urgent' && { branch }) },
    ]
    const definition = workflow([start, node('source', 'switch', { cases })], [edge('entry', 'start', 'source')])
    expect(validateWorkflow(definition, registry).valid).toBe(false)
  })
})
