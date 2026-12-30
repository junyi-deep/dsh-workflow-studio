// Verify a release through the real CLI, without writing to a user's DSH profile.
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'
import assert from 'node:assert/strict'
const root = fileURLToPath(new URL('..', import.meta.url))
const source = process.argv[2] || 'https://github.com/junyi-deep/dsh-workflow-studio'
const cli = process.env.DSH_TEST_CLI || 'dsh'
const dir = resolve(root, '.verification')
await mkdir(dir, { recursive: true })
const temp = await mkdtemp(resolve(dir, 'web-profile-'))
const env = {
  PATH: process.env.PATH,
  // Isolation applies to DSH accounts and data. Git and pnpm still need the
  // caller's configured network route to reach public repositories.
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:https?|no)_proxy$/i.test(key))),
  HOME: temp,
  XDG_CACHE_HOME: temp,
  XDG_CONFIG_HOME: temp,
  DSH_HOME: resolve(temp, 'dsh'),
  DSH_WORKFLOW_DATABASE: resolve(temp, 'db.sqlite'),
  DSH_WORKFLOW_SKILLS_HOME: resolve(temp, 'managed-skills'),
  DSH_TELEMETRY_DISABLED: '1',
  ISOLATED_PROFILE: resolve(temp, 'dsh'),
}
const options = { env, cwd: temp }
const command = (args) => {
  const r = spawnSync(cli, args, { ...options, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 })
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || String(r.error)).slice(-1800))
  return r.stdout
}
let host
try {
  const reservation = createServer()
  await new Promise((ok, fail) => {
    reservation.once('error', fail)
    reservation.listen(0, '127.0.0.1', ok)
  })
  const port = reservation.address().port
  await new Promise((ok) => reservation.close(ok))
  command(['plugin', '--profile', 'web', 'add', source])
  assert.match(command(['plugin', '--profile', 'web', 'list']), /dsh-workflow-studio/)
  assert.match(command(['--profile', 'web', '--dump-config']), /name:\s*dsh-workflow-studio/)
  console.log('CLI install, list and bundle patch passed.')
  host = spawn(cli, ['--profile', 'web', '--port', String(port), '--no-open'], options)
  let output = ''
  const more = (chunk) => {
    output += chunk.toString()
  }
  host.stdout.on('data', more)
  host.stderr.on('data', more)
  for (let i = 0; i < 300 && !output.includes('/?token=') && host.exitCode == null; i++) await delay(150)
  assert.ok(output.includes('/?token='), 'No local DSH web entry')
  const log = resolve(temp, 'startup.log')
  await writeFile(log, output, { mode: 0o600 })
  const check = spawnSync(process.execPath, [resolve(root, 'scripts/verify-slots.mjs'), log], {
    cwd: root,
    stdio: 'inherit',
    timeout: 150000,
  })
  assert.equal(check.status, 0, 'Sidebar check failed')
} finally {
  if (host && host.exitCode == null) {
    host.kill('SIGTERM')
    for (let i = 0; i < 60 && host.exitCode == null && host.signalCode == null; i++) await delay(100)
    if (host.exitCode == null && host.signalCode == null) host.kill('SIGKILL')
  }
  await rm(temp, { recursive: true, force: true, maxRetries: 3 })
}
