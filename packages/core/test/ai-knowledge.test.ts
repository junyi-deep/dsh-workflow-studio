import { describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Storage, WorkflowEngine, createDefaultRegistry, type ModelAdapter } from '../src/index.js'
import { edge, node, workflow } from './helpers.js'

function setup(model?: ModelAdapter, dataDirectory?: string) {
  const storage = new Storage(':memory:')
  const registry = createDefaultRegistry({ dataDirectory, adapters: { model } })
  return { storage, engine: new WorkflowEngine(storage, registry) }
}

describe('AI decision and local knowledge nodes', () => {
  it('validates AI decisions and forwards model parameters through the adapter port', async () => {
    let received: unknown
    const model: ModelAdapter = {
      async generate(request) {
        received = request.input
        return { output: { decision: 'approve', reason: 'Within policy', confidence: 0.94 }, tokens: 12 }
      },
    }
    const { storage, engine } = setup(model)
    const saved = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node('decision', 'ai-decision', {
            model: 'configured-model',
            rule: 'Approve safe requests',
            temperature: 0.1,
            maxTokens: 300,
          }),
          node('end', 'end'),
        ],
        [edge('a', 'start', 'decision'), edge('b', 'decision', 'end')],
      ),
    )
    const run = await engine.runWorkflow(saved.id, { amount: 42 })
    expect(run.state).toBe('SUCCESS')
    expect(run.output).toEqual({ decision: 'approve', reason: 'Within policy', confidence: 0.94 })
    expect(run.nodes.find((item) => item.nodeId === 'decision')?.tokens).toBe(12)
    expect(received).toMatchObject({
      model: 'configured-model',
      outputFormat: 'json',
      parameters: { temperature: 0.1, maxTokens: 300 },
    })
    storage.close()
  })

  it('fails malformed model decisions instead of treating them as valid control flow', async () => {
    const model: ModelAdapter = {
      async generate() {
        return { output: { decision: true, reason: 'Missing confidence' } }
      },
    }
    const { storage, engine } = setup(model)
    const saved = engine.saveWorkflow(
      workflow(
        [node('start', 'manual-trigger'), node('decision', 'ai-decision')],
        [edge('a', 'start', 'decision')],
      ),
    )
    const run = await engine.runWorkflow(saved.id)
    expect(run.state).toBe('FAILED')
    expect(run.error).toContain('AI decision must contain')
    expect(run.nodes.find((item) => item.nodeId === 'decision')?.output).toMatchObject({
      code: 'INVALID_AI_DECISION',
    })
    storage.close()
  })

  it('searches inline and confined Markdown documents using real lexical matching', async () => {
    const dataDirectory = await mkdtemp(path.join(tmpdir(), 'dsh-knowledge-'))
    await writeFile(
      path.join(dataDirectory, 'guide.md'),
      '# Deploy\n\nUse SQLite migrations for durable workflow storage.\n\n# Security\n\nCredentials use authenticated encryption.',
    )
    const { storage, engine } = setup(undefined, dataDirectory)
    const saved = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node('search', 'knowledge-search', { path: 'guide.md', query: 'SQLite migrations', limit: 2 }),
          node('end', 'end'),
        ],
        [edge('a', 'start', 'search'), edge('b', 'search', 'end')],
      ),
    )
    const run = await engine.runWorkflow(saved.id)
    expect(run.state).toBe('SUCCESS')
    expect(run.output).toMatchObject({
      total: 1,
      results: [{ id: 'section-2', matchedTerms: ['sqlite', 'migrations'] }],
    })
    expect((run.output as { results: Array<{ text: string }> }).results[0]?.text).toContain(
      'durable workflow storage',
    )

    const inline = engine.saveWorkflow(
      workflow(
        [
          node('start', 'manual-trigger'),
          node('search', 'knowledge-search', {
            documents: [
              { id: 'a', text: 'alpha beta' },
              { id: 'b', text: 'gamma' },
            ],
            query: '{{input}}',
          }),
        ],
        [edge('a', 'start', 'search')],
      ),
    )
    const inlineRun = await engine.runWorkflow(inline.id, 'beta')
    expect(inlineRun.state).toBe('SUCCESS')
    expect(inlineRun.output).toMatchObject({ total: 1, results: [{ id: 'a' }] })
    storage.close()
    await rm(dataDirectory, { recursive: true, force: true })
  })
})
