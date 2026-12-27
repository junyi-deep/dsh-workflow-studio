import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(new URL('../app/package.json', import.meta.url))
const viteBin = path.resolve(path.dirname(require.resolve('vite/package.json')), 'bin/vite.js')
const args = process.argv.slice(2)
let port = '7100'
let host = '127.0.0.1'
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--port' && args[index + 1]) port = args[++index]
  else if (args[index].startsWith('--port=')) port = args[index].slice(7)
  else if (args[index] === '--host' && args[index + 1]) host = args[++index]
  else if (args[index]?.startsWith('--host=')) host = args[index].slice(7)
}

const children = []
let stopping = false
function start(command, commandArgs, env = {}) {
  const child = spawn(command, commandArgs, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: 'inherit',
    detached: false,
  })
  children.push(child)
  child.on('exit', (code, signal) => {
    if (!stopping && code !== 0) {
      console.error(`[dsh-workflow] child exited (${code ?? signal}); stopping development servers`)
      stop(code || 1)
    }
  })
  return child
}

function stop(code = 0) {
  if (stopping) return
  stopping = true
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM')
  }
  setTimeout(() => process.exit(code), 250).unref()
}

process.on('SIGINT', () => stop())
process.on('SIGTERM', () => stop())

start(process.execPath, ['--import', 'tsx', 'packages/server/src/standalone.ts'], {
  PORT: process.env.PORT ?? '8787',
  HOST: process.env.API_HOST ?? '127.0.0.1',
  DSH_WORKFLOW_DATA: process.env.DSH_WORKFLOW_DATA ?? path.join(root, '.data'),
})
start(process.execPath, [viteBin, '--config', 'app/vite.config.ts', '--host', host, '--port', port])

console.log(`[dsh-workflow] Web: http://${host}:${port}/`)
console.log(`[dsh-workflow] API: http://127.0.0.1:${process.env.PORT ?? '8787'}/api`)
