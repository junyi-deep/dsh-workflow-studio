// Run with two already installed DSH CLIs and a packaged Studio tarball.
// Both launches use one disposable profile. Never open personal DSH data with a newer storage format.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, expect } from '@playwright/test'

const [legacy, current, artifact] = process.argv.slice(2).map((p) => resolve(p))
assert(legacy && current && artifact, 'Expected paths to a 0.3 CLI, a 0.4 CLI and the Studio package')
const folder = await realpath(await mkdtemp(join(tmpdir(), 'studio-upgrade-')))
const profile = join(folder, 'dsh')
const docs = join(folder, 'Documents')
const patch = join(folder, 'isolated.yml')
const env = {
  PATH: process.env.PATH,
  HOME: folder,
  USERPROFILE: folder,
  DSH_HOME: profile,
  ISOLATED_PROFILE: profile,
  XDG_CONFIG_HOME: folder,
  XDG_CACHE_HOME: folder,
  DSH_WORKFLOW_SKILLS_HOME: join(folder, 'managed'),
  DSH_WORKFLOW_DATABASE: join(folder, 'workflow.sqlite'),
  DSH_TELEMETRY_DISABLED: '1',
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(?:https?|no)_proxy$/i.test(k))),
}
const options = { env, cwd: folder }
const definition = JSON.parse(await readFile(new URL('../examples/06-warehouse-bindings.json', import.meta.url)))
const command = (cli, ...args) => {
  const child = spawnSync(cli, args, { ...options, timeout: 180000, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr?.slice(-1000) || 'DSH CLI failed')
  return child.stdout.trim()
}
async function launch(cli, browser, prior) {
  const version = command(cli, '--version')
  assert.match(version, prior ? /^0\.4\./ : /^0\.3\./)
  // An upgrade must preserve the existing installation and enablement state.
  if (!prior) command(cli, 'plugin', '--profile', 'web', 'add', artifact)
  assert.match(command(cli, 'plugin', '--profile', 'web', 'list'), /dsh-workflow-studio/)
  assert.match(command(cli, '--profile', 'web', '--dump-config'), /name:\s*dsh-workflow-studio/)
  const listener = createServer()
  await new Promise((res, rej) => listener.once('error', rej).listen(0, '127.0.0.1', res))
  const port = listener.address().port
  await new Promise((res) => listener.close(res))
  const host = spawn(cli, ['--profile', 'web', '--patch', patch, '--port', String(port), '--no-open'], options)
  let output = ''
  const collect = (chunk) => {
    output = (output + String(chunk)).slice(-32000)
  }
  host.stdout.on('data', collect)
  host.stderr.on('data', collect)
  const context = await browser.newContext()
  try {
    const origin = 'http://127.0.0.1:' + port
    const entry = () => output.split(/\s+/).find((s) => s.startsWith(origin + '/?token='))
    await expect.poll(() => !!entry(), { timeout: 45000 }).toBe(true)
    const page = await context.newPage()
    await page.goto(entry())
    const api = async (path, data, method = data ? 'POST' : 'GET') => {
      const response = await context.request.fetch(origin + '/workflow-studio/api/' + path, {
        method,
        headers: { 'x-studio-csrf': '1' },
        data,
        maxRedirects: 0,
      })
      assert(response.ok(), path + ' ' + response.status())
      return response.json()
    }
    const caps = await api('capabilities')
    assert(caps.dsh.available)
    if (prior) assert.equal(caps.dsh.version, version)
    console.log('Loaded plugin with DSH', version)
    let space
    await expect
      .poll(
        async () => {
          const catalog = await api('dsh/workspaces')
          space = catalog.items.find((w) => (prior ? w.id === prior.spaceId : w.sessions.length))
          return !!space
        },
        { timeout: 20000 },
      )
      .toBe(true)
    assert(space.path, 'Workspace must have a project path')
    const project = await realpath(space.path)
    assert(project.startsWith(folder + sep), 'Refusing to install outside the disposable directory')
    const managed = await api('skills/managed')
    const scope = managed.scopes.find((s) => s.path === project)
    assert(scope, 'Workspace must be selectable for project-level skills')
    if (prior) {
      assert.equal(scope.id, prior.scope)
      assert.equal(project, prior.project)
      assert(space.sessions.some((s) => s.id === prior.sessionId))
      assert.equal((await api('dsh/workspaces')).defaultId, space.id)
      assert.equal((await api('runs/' + prior.runId)).output, prior.output)
    } else {
      await api('dsh/workspaces/default', { workspaceId: space.id }, 'PATCH')
    }
    const workflow = prior ? await api('workflows/' + prior.workflowId) : await api('workflows', { definition })
    assert.equal(workflow.version, 1)
    const started = await api('workflows/' + workflow.id + '/run', {
      input: definition.exampleInput,
      expectedVersion: workflow.version,
    })
    let result
    await expect
      .poll(
        async () => {
          result = await api('runs/' + started.id)
          return result.state
        },
        { timeout: 15000 },
      )
      .toBe('SUCCESS')
    assert.match(result.output, /SO-2048.*116/)
    const change = async (action) => {
      const status = await api('skills/managed', {
        scope: scope.id,
        action,
        targets: ['dsh'],
        items: [{ kind: 'workflow', id: workflow.id, version: workflow.version, alias: 'warehouse-check' }],
      })
      assert.equal(status.results[0].ok, true, status.results[0].message)
    }
    if (!prior) await change('install')
    const state = await api('skills/managed?scope=' + encodeURIComponent(scope.id))
    const skillCommand = state.items.find((i) => i.id === workflow.id)?.targets.dsh
    assert(skillCommand && !skillCommand.stale, 'Project skill must remain available after upgrade')
    if (prior) {
      assert.equal(skillCommand.command, prior.command)
      assert.equal(result.output, prior.output)
      await change('remove')
      await change('install')
    }
    console.log('Workspace, session, project Skill, workflow and run verified on', version)
    return {
      project,
      spaceId: space.id,
      scope: scope.id,
      sessionId: space.sessions[0].id,
      workflowId: workflow.id,
      runId: started.id,
      output: result.output,
      command: skillCommand.command,
    }
  } finally {
    await context.close()
    if (host.exitCode == null && host.signalCode == null) host.kill('SIGTERM')
    for (let i = 0; i < 100 && host.exitCode == null && host.signalCode == null; i++) await delay(100)
    if (host.exitCode == null && host.signalCode == null) host.kill('SIGKILL')
  }
}
let browser
try {
  await mkdir(docs)
  await writeFile(
    patch,
    '- id: workspace-controller\n  config:\n    documentsDirectory: ' + JSON.stringify(docs) + '\n',
  )
  browser = await chromium.launch({ headless: true })
  const prior = await launch(legacy, browser)
  await launch(current, browser, prior)
} finally {
  await browser?.close()
  await rm(folder, { recursive: true, force: true, maxRetries: 4 })
}
