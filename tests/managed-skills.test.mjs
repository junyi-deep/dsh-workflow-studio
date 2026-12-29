import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { createStandaloneServices } from '@dsh-workflow/server'
import { createManagedSkills } from '../dsh/managed-skills.js'

const json = async (path) => JSON.parse(await readFile(path, 'utf8'))
const example = await json(new URL('../examples/04-parallel-join.json', import.meta.url))
const target = (dir) => json(join(dir, 'references/target.json'))

async function setup(t, projects = []) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dws-skills-')))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const root = join(home, 'managed')
  const database = join(home, 'studio.db')
  const open = () =>
    createStandaloneServices({
      database,
      recover: false,
      managedSkills: createManagedSkills({ database, root }),
      dsh: { workspaces: { available: () => true, list: async () => projects } },
    }).services
  let services
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await services?.close()
    await rm(home, { recursive: true, force: true })
  })
  services = open()
  return {
    home,
    dir: (slug) => join(home, 'skills', 'dws-workflow-' + slug),
    workflows: services.workflows,
    skills: services.managedSkills,
    sync: (action, ...flows) =>
      services.managedSkills.update({
        action,
        targets: ['dsh'],
        items: flows.map(({ id, version }) => ({ kind: 'workflow', id, version })),
      }),
    async restart() {
      await services.close()
      services = open()
      await services.managedSkills.list()
    },
  }
}

test('project selection is pinned to a workspace directory and isolated from other scopes', async (t) => {
  const projects = []
  const { home, workflows, skills, sync, dir } = await setup(t, projects)
  for (const title of ['a', 'b']) {
    const path = join(home, title)
    await mkdir(path)
    projects.push({ id: title, title, path, sessions: [] })
  }
  const flow = await workflows.create({ ...example, name: 'Dispatch' })
  await sync('install', flow)
  const [user, a, b] = (await skills.list()).scopes
  assert.equal(user.id, 'user')
  const apply = (scope, action = 'install') =>
    skills.update({
      scope,
      action,
      items: [{ kind: 'workflow', id: flow.id, version: flow.version }],
      targets: ['dsh', 'claude', 'codex'],
    })
  await assert.rejects(apply(join(home, 'arbitrary')), /项目已移动/)
  const installed = await apply(a.id)
  assert.ok(
    installed.results.every((r) => r.ok),
    JSON.stringify(installed.results),
  )
  assert.equal(installed.items[0].targets.dsh.command, '/dws-workflow-dispatch-2')
  assert.equal(installed.items[0].targets.claude.command, '/dws-workflow:Dispatch')
  assert.equal(installed.items[0].targets.codex.command, '$dws-workflow-dispatch')
  assert.deepEqual((await skills.list(b.id)).items[0].targets, {})
  const project = await target(join(a.path, '.dsh', 'skills', 'dws-workflow-dispatch-2'))
  assert.equal((await invoke(project, { action: 'run' })).state, 'SUCCESS')
  const previous = projects[0].path
  projects[0].path = b.path
  await assert.rejects(apply(a.id), /项目已移动/)
  assert.match(await invoke(project, { action: 'describe' }, {}, 500), /重新打开/)
  projects[0].path = previous
  const removed = await apply(a.id, 'remove')
  assert.ok(
    removed.results.every((r) => r.ok),
    JSON.stringify(removed.results),
  )
  assert.deepEqual(removed.items[0].targets, {})
  assert.equal(
    (await invoke(await target(dir('dispatch')), { action: 'describe' })).command,
    '/dws-workflow-dispatch',
  )
  for (const host of ['dsh', 'claude', 'codex'])
    await symlink(home, join(b.path, '.' + host), process.platform === 'win32' ? 'junction' : 'dir')
  assert.ok((await apply(b.id)).results.every((r) => !r.ok))
  assert.equal((await skills.list()).items[0].targets.dsh.command, '/dws-workflow-dispatch')
})

async function invoke({ endpoint, key }, body, headers = {}, status = 200) {
  const { port, token } = await json(endpoint)
  const response = await fetch('http://127.0.0.1:' + port + '/invoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...headers },
    body: JSON.stringify({ key, ...body }),
  })
  const data = await response.json()
  assert.equal(response.status, status)
  return data.result ?? data.error
}

test('DSH resolves same-name commands and scopes execution status to one installation', async (t) => {
  const { workflows, sync, dir, restart } = await setup(t)
  const a = await workflows.create({ ...example, name: 'Dispatch' })
  const b = await workflows.create({ ...example, name: 'Dispatch' })
  const { items, results } = await sync('install', a, b)
  assert.ok(results[0].ok, results[0].message)
  const commands = [a, b].map((flow) => items.find((item) => item.id === flow.id).targets.dsh.command)
  assert.deepEqual(commands, ['/dws-workflow-dispatch', '/dws-workflow-dispatch-2'])
  const first = await target(dir('dispatch'))
  const second = await target(dir('dispatch-2'))
  const run = { action: 'run' }
  await invoke(first, run, { origin: 'https://example.test' }, 403)
  await invoke(first, run, { authorization: 'Bearer ' + '0'.repeat(64) }, 403)
  const { stdout } = await promisify(execFile)(process.execPath, [
    join(dir('dispatch'), 'scripts/run.mjs'),
    '--run',
  ])
  const { state, runId } = JSON.parse(stdout)
  assert.equal(state, 'SUCCESS')
  const status = { action: 'status', runId }
  assert.equal((await invoke(first, status)).runId, runId)
  assert.match(await invoke(second, status, {}, 500), /找不到/)

  await restart()
  assert.equal((await invoke(first, status)).state, 'SUCCESS')
  await sync('install', a)
  const replacement = await target(dir('dispatch'))
  assert.notEqual(replacement.key, first.key)
  assert.match(await invoke(first, run, {}, 500), /已移除或更新/)
  assert.match(await invoke(replacement, status, {}, 500), /找不到/)
  await sync('remove', a)
  assert.match(await invoke(replacement, run, {}, 500), /已移除或更新/)
  assert.equal((await invoke(second, { action: 'describe' })).command, commands[1])
  await sync('remove', b)
  await assert.rejects(readFile(second.endpoint), { code: 'ENOENT' })
})

test('changed and deleted workflows cannot execute from stale installations', async (t) => {
  const { workflows, skills, sync, dir } = await setup(t)
  const flow = await workflows.create({ ...example, name: 'Report' })
  await sync('install', flow)
  const original = await target(dir('report'))
  const changed = await workflows.update(flow.id, { ...example, name: 'Daily report' }, flow.version)
  assert.equal((await skills.list()).items[0].targets.dsh.stale, true)
  assert.match(await invoke(original, { action: 'run' }, {}, 500), /已更改/)
  await sync('install', changed)
  const updated = await target(dir('report'))
  assert.equal((await invoke(updated, { action: 'describe' })).version, changed.version)
  await workflows.delete(flow.id, { expectedVersion: changed.version })
  assert.equal((await skills.list()).items[0].missing, true)
  assert.match(await invoke(updated, { action: 'run' }, {}, 500), /已更改/)
})

test('foreign DSH skill directories survive a failed batch install', async (t) => {
  const { workflows, skills, sync, dir } = await setup(t)
  const a = await workflows.create({ ...example, name: 'Alpha' })
  const b = await workflows.create({ ...example, name: 'Beta' })
  await mkdir(dir('beta'), { recursive: true })
  const file = join(dir('beta'), 'SKILL.md')
  await writeFile(file, 'user content')
  const { results } = await sync('install', a, b)
  assert.equal(results[0].ok, false)
  assert.match(results[0].message, /已存在同名/)
  assert.equal(await readFile(file, 'utf8'), 'user content')
  await assert.rejects(target(dir('alpha')), { code: 'ENOENT' })
  assert.ok((await skills.list()).items.every((item) => !item.targets.dsh))
})
