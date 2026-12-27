import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createDockerSandbox, type CodeExecutionRequest } from '../src/index.js'

const calls = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ spawn: calls, spawnSync: vi.fn() }))

function processDouble() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    kill() {
      setImmediate(() => child.emit('close', null))
    },
  })
  return child
}

const code = createDockerSandbox()
function run(patch: Partial<CodeExecutionRequest> = {}) {
  return code.execute({
    language: 'javascript',
    code: 'return input.n + 1',
    memoryMb: 128,
    input: { n: 41 },
    timeoutMs: 1000,
    signal: new AbortController().signal,
    ...patch,
  })
}

describe('Docker sandbox contract', () => {
  beforeEach(() => {
    calls.mockReset()
    calls.mockImplementation(() => {
      const child = processDouble()
      setImmediate(() => child.emit('close', 0))
      return child
    })
  })

  it('rejects unsupported resource limits, cancelled jobs and oversized inputs before spawning', async () => {
    await expect(run({ memoryMb: 513 })).rejects.toMatchObject({ code: 'INVALID_NODE_CONFIG' })
    await expect(run({ timeoutMs: 0 })).rejects.toMatchObject({ code: 'INVALID_NODE_CONFIG' })
    await expect(run({ input: 'x'.repeat(1_048_576) })).rejects.toMatchObject({ code: 'SANDBOX_INPUT_LIMIT' })
    await expect(run({ signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(calls).not.toHaveBeenCalled()
  })

  it('sends code only through stdin and never mounts a workspace or forwards credentials', async () => {
    const child = processDouble()
    calls.mockImplementationOnce(() => {
      setImmediate(() => {
        child.stdout.write('{"output":42}')
        child.emit('close', 0)
      })
      return child
    })
    expect(await run()).toBe(42)
    const [executable, args, opts] = calls.mock.calls[0]
    expect(executable).toBe('docker')
    expect(args).toEqual(
      expect.arrayContaining([
        '--network=none',
        '--read-only',
        '--user=65534:65534',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges=true',
        '--pull=never',
        '--rm',
        '--pids-limit=32',
        '--memory=128m',
        'node:24-alpine',
      ]),
    )
    expect(args.join(' ')).not.toMatch(/--mount|--volume|--env|return input.n/)
    expect(
      Object.keys(opts.env).every((key) => ['HOME', 'PATH', 'DOCKER_CONFIG', 'DOCKER_HOST'].includes(key)),
    ).toBe(true)
    expect(JSON.parse(child.stdin.read().toString())).toMatchObject({
      input: { n: 41 },
      code: 'return input.n + 1',
    })
  })

  it('kills an overlong job and explicitly removes its own container', async () => {
    calls.mockImplementationOnce(processDouble)
    await expect(run({ timeoutMs: 20 })).rejects.toMatchObject({ code: 'NODE_TIMEOUT' })
    const args = calls.mock.calls[0][1]
    expect(calls.mock.calls[1][1]).toEqual(['rm', '--force', args[args.indexOf('--name') + 1]])
  })
})
