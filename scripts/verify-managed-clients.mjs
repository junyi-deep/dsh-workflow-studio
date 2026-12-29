// Opt-in integration test. Requires local Claude Code, Codex and Playwright Chromium.
// DWS_DSH_NODE_MODULES can point to a DSH host node_modules with @deepseek-ai
// packages. No model requests or external sites are needed.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { recordingToBrowserCommands } from '@dsh-workflow/core'
import { createStandaloneServices } from '@dsh-workflow/server'
import { chromium } from 'playwright'
import { createPlaywrightBrowserServices } from '../dsh/browser.js'
import { createManagedSkills } from '../dsh/managed-skills.js'

const project = fileURLToPath(new URL('../', import.meta.url))
const modules = resolve(
  process.env.DWS_DSH_NODE_MODULES ??
    join(project, '.verification/production/host/node_modules/.pnpm/node_modules'),
)
const providerAvailable =
  !!process.env.DWS_DSH_NODE_MODULES || existsSync(join(modules, '@deepseek-ai/dsh-skill-filesystem'))
const cwd = await realpath(await mkdtemp(join(tmpdir(), 'dws skills-')))
const projectRoot = join(cwd, '项目 A')
const execute = promisify(execFile)
const targets = ['dsh', 'codex', 'claude']
const workflow = { kind: 'workflow', title: '筛选订单', slug: 'shai-xuan-ding-dan' }
const review = { kind: 'workflow', title: '复核订单', slug: 'order-review', alias: 'order-review' }
const browser = { kind: 'browser', title: '查库存', slug: 'cha-ku-cun' }

// Use a disposable home, client registries and database, outside any project.
// Never give client subprocesses the caller's credentials or model endpoints.
for (const key of Object.keys(process.env)) {
  if (!/^(PATH|LANG|LC_ALL|SystemRoot|PATHEXT|CODEX_PATH|CLAUDE_CODE_EXECUTABLE)$/i.test(key))
    delete process.env[key]
}
for (const key of [
  'DSH_HOME',
  'DSH_AGENTS_HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
]) {
  process.env[key] = join(cwd, key)
  await mkdir(process.env[key])
}
Object.assign(process.env, {
  USERPROFILE: process.env.HOME,
  TMPDIR: cwd,
  TEMP: cwd,
  TMP: cwd,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1',
  ALL_PROXY: 'http://127.0.0.1:1',
})
const options = { cwd, windowsHide: true, timeout: 25000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }
const codex = process.env.CODEX_PATH || 'codex'
const claude = process.env.CLAUDE_CODE_EXECUTABLE || 'claude'

async function output(command, args, input = '', directory = cwd) {
  const task = execute(command, args, { ...options, cwd: directory })
  task.child.stdin.end(input)
  return (await task).stdout
}

async function dshSkills(directory) {
  if (!providerAvailable) {
    const folders = [join(process.env.DSH_HOME, 'skills')]
    if (directory) folders.push(join(directory, '.dsh', 'skills'))
    const skills = []
    for (const dir of folders) {
      if (!existsSync(dir)) continue
      for (const name of await readdir(dir)) {
        const path = join(dir, name, 'SKILL.md')
        assert.equal((await readFile(path, 'utf8')).split('\n')[1], 'name: ' + name)
        skills.push({ name, path })
      }
    }
    return skills
  }
  const load = (pkg) => import(pathToFileURL(join(modules, '@deepseek-ai', pkg, 'lib/index.js')).href)
  const { Context } = await load('cordis')
  const { FileSystemSkillProvider } = await load('dsh-skill-filesystem')
  const provider = new FileSystemSkillProvider(
    new Context(),
    { signal: new AbortController().signal, invalidate() {} },
    { watch: false },
  )
  try {
    const list = await provider.list({ cwd: directory ?? cwd })
    return await Promise.all((list.candidates ?? list).map((candidate) => provider.get(candidate, {})))
  } finally {
    await provider.dispose()
  }
}

async function claudeSkills(directory) {
  // Only the SDK initialization frame, never a user turn.
  const frame = { type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } }
  const raw = await output(
    claude,
    [
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--tools',
      '',
      '--strict-mcp-config',
    ],
    JSON.stringify(frame) + '\n',
    directory,
  )
  const frames = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const commands = frames.find((item) => item.response?.response?.commands)?.response.response.commands
  assert.ok(commands, 'Claude Code initialization did not return a command list')
  return commands.filter((cmd) => cmd.name.startsWith('dws-'))
}

async function codexSkills(directory = cwd) {
  const child = spawn(codex, ['app-server'], {
    cwd: directory,
    windowsHide: true,
    timeout: 20000,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = once(child, 'close')
  const send = (method, params = {}, id) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  send(
    'initialize',
    { clientInfo: { name: 'dws-check', version: '1.0.0' }, capabilities: { experimentalApi: true } },
    1,
  )
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const { id, result, error } = JSON.parse(line)
      assert.ok(!error, error?.message)
      if (id === 1) {
        send('initialized')
        send('skills/list', { cwds: [directory], forceReload: true }, 2)
      }
      if (id === 2) {
        const data = result.data[0]
        assert.deepEqual(data.errors, [])
        return data.skills.filter((skill) => skill.enabled && skill.name.startsWith('dws-'))
      }
    }
    assert.fail('Codex app-server exited without a skills/list response')
  } finally {
    child.stdin.end()
    child.kill()
    await closed
  }
}

function nameFor({ kind, slug, title, alias }, target, directory) {
  const flat = target === 'dsh' || (target === 'codex' && directory)
  return 'dws-' + kind + (flat ? '-' : ':') + (target === 'claude' ? (alias ?? title) : slug)
}

async function verifyClients(expected, items, directory, inherited = []) {
  const [dsh, codex, claude] = await Promise.all([
    dshSkills(directory),
    codexSkills(directory),
    claudeSkills(directory),
  ])
  const clients = { dsh, codex, claude }
  const installed = []
  for (const target of targets) {
    const commands = clients[target]
    assert.deepEqual(
      commands.map((c) => c.name).sort(),
      [
        ...expected.map((item) => nameFor(item, target, directory)),
        ...inherited.map((item) => nameFor(item, target)),
      ].sort(),
      target,
    )
    for (const item of expected) {
      const { kind, slug } = item
      const name = nameFor(item, target, directory)
      const discovered = commands.find((c) => c.name === name)
      if (directory && target === 'codex') assert.equal(discovered.scope, 'repo')
      if (directory && target === 'dsh' && providerAvailable) assert.equal(discovered.source, 'project-dsh')
      const command = (target === 'codex' ? '$' : '/') + name
      const registered = items.find((entry) => entry.kind === kind && entry.name === item.title)
      assert.equal(registered.targets[target].command, command)
      const path =
        target !== 'claude'
          ? discovered.path
          : directory
            ? join(directory, '.claude', 'skills', 'dws-' + kind + '-' + slug, 'SKILL.md')
            : join(process.env.CLAUDE_CONFIG_DIR, 'skills', 'dws-' + kind, 'skills', slug, 'SKILL.md')
      assert.ok((await realpath(path)).startsWith(cwd + sep))
      const run = join(dirname(path), 'scripts', 'run.mjs')
      assert.ok((await realpath(run)).startsWith(cwd + sep))
      const describe = JSON.parse(await output(process.execPath, [run, '--describe']))
      assert.equal(describe.command, command)
      assert.equal(describe.name, item.title)
      installed.push({ kind, command, run, id: registered.id })
    }
  }
  return installed
}

async function test(services, url) {
  const definition = JSON.parse(await readFile(join(project, 'examples/02-filter-map.json'), 'utf8'))
  definition.name = workflow.title
  const input = definition.exampleInput
  const saved = await services.workflows.create(definition)
  const second = await services.workflows.create({ ...definition, name: review.title })
  const timestamp = new Date().toISOString()
  const recording = {
    version: '1.0',
    name: browser.title,
    startedAt: timestamp,
    initialUrl: url,
    steps: [
      { id: 'sku', timestamp, operation: 'fill', locator: { kind: 'locator', value: '#sku' }, value: 'A-17' },
      { id: 'search', timestamp, operation: 'click', locator: { kind: 'getByText', value: '查询' } },
      { id: 'stock', timestamp, operation: 'extract-text', locator: { kind: 'locator', value: '#stock' } },
    ],
  }
  const script = services.browserScripts.saveBrowserScript(recording, recordingToBrowserCommands(recording))
  const flow = { kind: workflow.kind, id: saved.id, version: saved.version }
  const audit = { kind: review.kind, id: second.id, version: second.version, alias: review.alias }
  const record = { kind: browser.kind, id: script.id, version: script.version }
  const update = async (action, items, scope = 'user') => {
    const result = await services.managedSkills.update(
      { action, items, targets, scope },
      new AbortController().signal,
    )
    assert.deepEqual(
      result.results.map((r) => r.ok),
      [true, true, true],
      JSON.stringify(result.results),
    )
    return result.items
  }
  const installed = await verifyClients(
    [workflow, review, browser],
    await update('install', [flow, audit, record]),
  )
  await runInstalled(services, installed, input)
  // One workflow survives while its sibling and the entire browser group are removed.
  const remaining = await update('remove', [audit, record])
  const { scopes } = await services.managedSkills.list()
  const scope = scopes.find((s) => s.path === projectRoot).id
  const local = await update('install', [audit, record], scope)
  // Outside the workspace only the user command survives. Uninstalling it
  // must leave the workspace commands and their original bindings intact.
  await verifyClients([workflow], remaining)
  const localCommands = await verifyClients([review, browser], local, projectRoot, [workflow])
  await verifyClients([], await update('remove', [flow]))
  await runInstalled(services, localCommands, input)
  await verifyClients([], await update('remove', [audit, record], scope), projectRoot)
  console.log('PASS installation, discovery, execution, status, scope isolation, partial and complete removal')
  console.log('DSH verification used', providerAvailable ? 'FileSystemSkillProvider' : 'the installed skill files')
}

async function runInstalled(services, installed, input) {
  const ids = new Set()
  for (const { kind, command, run, id } of installed) {
    if (kind === 'browser') {
      const result = JSON.parse(await output(process.execPath, [run, '--run']))
      assert.equal(result.state, 'SUCCESS')
      assert.deepEqual(result.output, ['A-17 库存 23'])
      console.log('PASS', command, result.state)
      continue
    }
    const result = JSON.parse(await output(process.execPath, [run, '--run', '--input'], JSON.stringify(input)))
    assert.equal(result.state, 'SUCCESS')
    assert.deepEqual(result.output, ['Release workflow', 'Review credentials'])
    assert.equal((await services.runs.get(result.runId)).workflowId, id)
    assert.deepEqual(JSON.parse(await output(process.execPath, [run, '--status', result.runId])), result)
    ids.add(result.runId)
    console.log('PASS', command, result.state)
  }
  assert.equal(ids.size, installed.filter((item) => item.kind === 'workflow').length)
}

const page = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  response.end(
    `<input id="sku"><button onclick="document.querySelector('#stock').textContent=document.querySelector('#sku').value+' 库存 23'">查询</button><p id="stock"></p>`,
  )
})
const sidecar = createPlaywrightBrowserServices({
  driver: { chromium },
  headless: true,
  dataDirectory: join(cwd, 'browser'),
  launchOptions: { proxy: { server: 'http://127.0.0.1:1', bypass: '127.0.0.1' } },
})
try {
  await mkdir(join(projectRoot, '.git'), { recursive: true })
  page.listen(0, '127.0.0.1')
  await once(page, 'listening')
  const database = join(cwd, 'studio.db')
  const managedSkills = createManagedSkills({ database, root: join(cwd, 'registry') })
  const workspaces = {
    available: () => true,
    list: async () => [{ id: 'a', title: 'A', path: projectRoot, sessions: [] }],
  }
  const { services } = createStandaloneServices({
    database,
    managedSkills,
    browser: sidecar.services,
    dsh: { workspaces },
  })
  try {
    await test(services, 'http://127.0.0.1:' + page.address().port + '/orders')
  } finally {
    await services.close()
  }
} finally {
  page.close()
  page.closeAllConnections()
  await sidecar.close()
  await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
}
