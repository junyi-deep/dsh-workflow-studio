import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createNativeExecutor, type CodeExecutionRequest } from '../src/index.js'

function run(code: string, options: Partial<CodeExecutionRequest> = {}, cwd?: string) {
  return createNativeExecutor(cwd).execute({
    language: 'javascript',
    code,
    memoryMb: 128,
    timeoutMs: 8000,
    signal: new AbortController().signal,
    input: { text: '本机 "test"\n' },
    ...options,
  })
}

describe('native code execution', () => {
  it('uses the chosen directory and supports require, async imports and TypeScript', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native studio-'))
    try {
      const result = await run(
        `
        const fs = require('node:fs')
        const file: string = 'result.txt'
        fs.writeFileSync(file, input.text)
        console.log(input)
        return (await import('node:fs/promises')).readFile(file, 'utf8')
      `,
        { language: 'typescript' },
        dir,
      )
      expect(result).toBe('本机 "test"\n')
      expect(await readFile(join(dir, 'result.txt'), 'utf8')).toBe(result)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('does not surface source or captured diagnostics when execution fails', async () => {
    await expect(run('throw new Error("private text")')).rejects.toMatchObject({
      code: 'NATIVE_EXECUTION_FAILED',
      message: expect.not.stringContaining('private text'),
    })
  })

  it('bounds output and supports timeout and cancellation', async () => {
    await expect(run('return "x".repeat(1050000)')).rejects.toMatchObject({ code: 'SANDBOX_OUTPUT_LIMIT' })
    await expect(run('while(true) {}', { timeoutMs: 300 })).rejects.toMatchObject({ code: 'NODE_TIMEOUT' })
    const cancel = new AbortController()
    const pending = run('setInterval(() => {}, 500)', { signal: cancel.signal })
    setTimeout(() => cancel.abort(), 200)
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
  }, 12000)
})
