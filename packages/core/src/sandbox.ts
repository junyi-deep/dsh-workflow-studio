import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CodeExecutionAdapter, CodeExecutionRequest } from './adapters.js'
import { CancellationError, TimeoutError, WorkflowError } from './errors.js'

const MAX_PAYLOAD = 1_048_576
const MAX_DIAGNOSTICS = 65_536
const MAX_TIMEOUT_MS = 3_600_000

// Constant child process entrypoints. User code and input are sent via stdin.
const nodeRunner = `
import { readFileSync } from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
const { language, code, input } = JSON.parse(readFileSync(0, 'utf8'))
console.log = console.info = console.debug = console.error
const body = 'async function main(input) {\\n' + code + '\\n}'
// Node 26 only accepts strip. Keep transform for older Node.js versions.
const mode = Number.parseInt(process.versions.node, 10) >= 26 ? 'strip' : 'transform'
const source = language === 'typescript' ? stripTypeScriptTypes(body, { mode }) : body
const fn = new Function('require', '"use strict";\\n' + source + '\\nreturn main')(createRequire(import.meta.url))
const value = await fn(input)
process.stdout.write(JSON.stringify({ output: value === undefined ? null : value }))
`
const pythonRunner = `
import asyncio, contextlib, json, sys, textwrap
request = json.load(sys.stdin)
source = 'async def main(input):\\n' + textwrap.indent(request['code'], '    ')
scope = {}
with contextlib.redirect_stdout(sys.stderr):
    exec(compile(source, '<workflow>', 'exec'), scope)
    result = asyncio.run(scope['main'](request['input']))
json.dump({'output': result}, sys.stdout, allow_nan=False)
`

function validate(request: CodeExecutionRequest): string {
  if (!['javascript', 'typescript', 'python'].includes(request.language)) {
    throw new WorkflowError('Unsupported sandbox language', 'INVALID_NODE_CONFIG')
  }
  if (typeof request.code !== 'string' || !request.code.trim()) {
    throw new WorkflowError('Code is required', 'INVALID_NODE_CONFIG')
  }
  if (!Number.isInteger(request.memoryMb) || request.memoryMb < 32 || request.memoryMb > 512) {
    throw new WorkflowError('Sandbox memory must be between 32 and 512 MB', 'INVALID_NODE_CONFIG')
  }
  if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > MAX_TIMEOUT_MS) {
    throw new WorkflowError('Sandbox timeout must be between 1 ms and 1 hour', 'INVALID_NODE_CONFIG')
  }
  const payload = JSON.stringify({ language: request.language, code: request.code, input: request.input ?? null })
  if (Buffer.byteLength(payload) > MAX_PAYLOAD) {
    throw new WorkflowError('Sandbox code and input exceed 1 MiB', 'SANDBOX_INPUT_LIMIT')
  }
  return payload
}

async function run(
  request: CodeExecutionRequest,
  payload: string,
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  native?: { cwd: string; runtime: string },
): Promise<unknown> {
  if (request.signal.aborted) throw new CancellationError()
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env,
      cwd: native?.cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: !!native && process.platform !== 'win32',
    })
    const chunks: Buffer[] = []
    let outputBytes = 0
    let diagnosticBytes = 0
    let failure: Error | undefined
    const stop = (error: Error) => {
      if (failure) return
      failure = error
      // Native scripts can launch subprocesses that inherit the result pipes.
      if (native && child.pid) {
        if (process.platform === 'win32') {
          spawnSync(
            join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/PID', String(child.pid), '/T', '/F'],
            { windowsHide: true, stdio: 'ignore', timeout: 2000 },
          )
        } else {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {
            /* Already exited. */
          }
        }
        child.stdout.destroy()
        child.stderr.destroy()
      }
      child.kill('SIGKILL')
    }
    const aborted = () => stop(new CancellationError())
    request.signal.addEventListener('abort', aborted, { once: true })
    const timer = setTimeout(() => stop(new TimeoutError(request.timeoutMs)), request.timeoutMs)
    child.once('error', () =>
      stop(
        new WorkflowError(
          native
            ? '无法启动本机 ' + native.runtime + '，请检查运行时和工作目录。'
            : 'WebAssembly runner is unavailable',
          native ? 'NATIVE_UNAVAILABLE' : 'SANDBOX_UNAVAILABLE',
        ),
      ),
    )
    child.stdin.on('error', () => {
      /* A child process may exit before reading stdin. Use its exit code. */
    })
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length
      if (outputBytes > MAX_PAYLOAD)
        stop(new WorkflowError('Sandbox output exceeds 1 MiB', 'SANDBOX_OUTPUT_LIMIT'))
      else chunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      // Do not include diagnostics in host logs. They may contain sensitive input.
      diagnosticBytes += chunk.length
      if (diagnosticBytes > MAX_DIAGNOSTICS)
        stop(new WorkflowError('Sandbox diagnostics exceed 64 KiB', 'SANDBOX_OUTPUT_LIMIT'))
    })
    child.once('close', (status) => {
      clearTimeout(timer)
      request.signal.removeEventListener('abort', aborted)
      if (failure) {
        reject(failure)
        return
      }
      if (status !== 0 || !outputBytes) {
        reject(
          new WorkflowError(
            native
              ? '本机 ' + native.runtime + ' 执行失败，退出码 ' + status
              : 'Code execution failed in the sandbox (exit ' + status + ')',
            native ? 'NATIVE_EXECUTION_FAILED' : 'SANDBOX_EXECUTION_FAILED',
          ),
        )
        return
      }
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!Object.hasOwn(result, 'output')) throw new Error()
        resolve(result.output)
      } catch {
        reject(new WorkflowError('Code must return a JSON-serializable value', 'SANDBOX_INVALID_RESULT'))
      }
    })
    child.stdin.end(payload)
  })
}

function nativePython(): [string, string[]] {
  if (process.env.DSH_WORKFLOW_PYTHON) return [process.env.DSH_WORKFLOW_PYTHON, []]
  if (process.platform !== 'win32') return ['python3', []]
  // The WindowsApps python.exe alias can open the Microsoft Store.
  const launcher = join(process.env.SystemRoot || 'C:\\Windows', 'py.exe')
  return !process.env.VIRTUAL_ENV && existsSync(launcher) ? [launcher, ['-3']] : ['python', []]
}

/** Unrestricted user privileges. The process boundary supports cancellation,
 * not isolation. Never use this as a fallback when a sandbox fails. */
export function createNativeExecutor(
  cwd = process.env.DSH_WORKFLOW_NATIVE_CWD || process.cwd(),
): CodeExecutionAdapter {
  return {
    async execute(request) {
      if (request.signal.aborted) throw new CancellationError()
      const payload = validate(request)
      const env = { ...process.env }
      delete env.DSH_WORKFLOW_MASTER_KEY
      delete env.DSH_WORKFLOW_AUTH_TOKEN
      if (request.language === 'python') {
        const [python, args] = nativePython()
        return run(request, payload, python, [...args, '-X', 'utf8', '-c', pythonRunner], env, {
          cwd,
          runtime: 'Python 3',
        })
      }
      if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
      return run(
        request,
        payload,
        process.execPath,
        ['--no-warnings', '--max-old-space-size=' + request.memoryMb, '--input-type=module', '-e', nodeRunner],
        env,
        { cwd, runtime: 'Node.js' },
      )
    },
  }
}

declare const __STUDIO_PACKAGED__: boolean

/** WASI supplies only virtual files. The separate process bounds time, guest
 * linear memory (64 KiB pages) and host JS heap, including the TS transform. */
export function createWasmSandbox(): CodeExecutionAdapter {
  const packaged = typeof __STUDIO_PACKAGED__ !== 'undefined' && __STUDIO_PACKAGED__
  const runner = fileURLToPath(
    new URL(packaged ? '../packages/core/wasm-runner.mjs' : '../wasm-runner.mjs', import.meta.url),
  )
  return {
    async execute(request) {
      if (request.signal.aborted) throw new CancellationError()
      const payload = validate(request)
      return run(
        request,
        payload,
        process.execPath,
        ['--no-warnings', '--max-old-space-size=128', '--wasm-max-mem-pages=' + request.memoryMb * 16, runner],
        {
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
          ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
        },
      )
    },
  }
}
