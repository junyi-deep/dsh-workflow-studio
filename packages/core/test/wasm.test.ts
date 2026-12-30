import { describe, expect, it } from 'vitest'
import { createWasmSandbox, type CodeExecutionRequest } from '../src/index.js'

const sandbox = createWasmSandbox()
function run(
  language: CodeExecutionRequest['language'],
  code: string,
  options: Partial<CodeExecutionRequest> = {},
) {
  return sandbox.execute({
    language,
    code,
    memoryMb: 128,
    timeoutMs: 8000,
    signal: new AbortController().signal,
    input: { n: 41, text: '测试 "quoted"\n' },
    ...options,
  })
}

describe('built-in WASI code execution', () => {
  it.each([
    ['javascript', 'console.log(input); return [await Promise.resolve(input.n + 1), input.text]'],
    ['typescript', 'const n: number = input.n; return [n + 1, input.text]'],
    ['python', 'import math\nprint(input)\nreturn [math.floor(input["n"]) + 1, input["text"]]'],
  ] as const)(
    'runs %s without Docker or host language tools',
    async (language, code) => {
      expect(await run(language, code)).toEqual([42, '测试 "quoted"\n'])
    },
    10000,
  )

  it('does not expose Node or host files and environment', async () => {
    expect(await run('javascript', 'return [typeof process, typeof require]')).toEqual(['undefined', 'undefined'])
    expect(
      await run('python', 'import os\nreturn [dict(os.environ), os.path.exists(input)]', {
        input: process.execPath,
      }),
    ).toEqual([{}, false])
  }, 10000)

  it('limits output, interrupts infinite loops and cancels in-flight jobs', async () => {
    await expect(run('javascript', 'return "x".repeat(1050000)')).rejects.toMatchObject({
      code: 'SANDBOX_OUTPUT_LIMIT',
    })
    await expect(run('javascript', 'while(true){}', { timeoutMs: 500 })).rejects.toMatchObject({
      code: 'NODE_TIMEOUT',
    })
    const controller = new AbortController()
    const pending = run('python', 'while True: pass', { signal: controller.signal })
    setTimeout(() => controller.abort(), 100)
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
  }, 10000)
})
