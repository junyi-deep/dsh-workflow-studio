import { readFileSync, readdirSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Storage, WorkflowEngine, createDefaultRegistry } from '../src/index.js'

// Exercise the shipped workflows with the real engine, including the HTTP
// executor's URL checks. Only DNS and the transport are simulated. In some
// runner networks api.github.com resolves to a reserved proxy address.
const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup }))
const request = vi.fn<typeof fetch>()
const directory = new URL('../../../examples/', import.meta.url)
const examples = readdirSync(directory).filter((file) => file.endsWith('.json'))
const httpExample = '01-http-condition.json'

async function execute(file: string) {
  const definition = JSON.parse(readFileSync(new URL(file, directory), 'utf8'))
  const storage = new Storage(':memory:')
  try {
    const engine = new WorkflowEngine(storage, createDefaultRegistry())
    const workflow = engine.saveWorkflow(definition)
    return await engine.runWorkflow(workflow.id, definition.exampleInput ?? null)
  } finally {
    storage.close()
  }
}

describe('bundled workflows', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', request)
    lookup.mockResolvedValue([{ address: '140.82.112.6', family: 4 }])
  })
  afterEach(() => {
    request.mockReset()
    lookup.mockReset()
    vi.unstubAllGlobals()
  })

  it.each(examples.filter((file) => file !== httpExample))('runs %s with its example input', async (file) => {
    const run = await execute(file)
    expect(run.state, run.error ?? undefined).toBe('SUCCESS')
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    [200, 'success'],
    [403, 'failure'],
  ] as const)('selects the correct branch for HTTP %i', async (status, terminal) => {
    request.mockImplementation(async () => Response.json({ status }, { status }))
    const run = await execute(httpExample)
    expect(run.state, run.error ?? undefined).toBe('SUCCESS')
    expect(lookup).toHaveBeenCalledWith('api.github.com', expect.objectContaining({ all: true }))
    expect(request).toHaveBeenCalledTimes(1)
    const [url, options] = request.mock.calls[0]!
    expect(String(url)).toBe('https://api.github.com/repos/deepseek-ai/deepseek-harness')
    expect(options?.method).toBe('GET')
    expect(new Headers(options?.headers).get('accept')).toBe('application/vnd.github+json')
    const ends = run.nodes.filter((n) => ['success', 'failure'].includes(n.nodeId) && n.state === 'SUCCESS')
    expect(ends.map((n) => n.nodeId)).toEqual([terminal])
  })

  it('blocks a mixed public and reserved DNS result before sending the request', async () => {
    lookup.mockResolvedValue([
      { address: '140.82.112.6', family: 4 },
      { address: '198.18.0.12', family: 4 },
    ])
    const run = await execute(httpExample)
    expect(run.state).toBe('FAILED')
    expect(run.nodes.find((n) => n.nodeId === 'http')?.output).toMatchObject({ code: 'SSRF_BLOCKED' })
    expect(request).not.toHaveBeenCalled()
  })
})
