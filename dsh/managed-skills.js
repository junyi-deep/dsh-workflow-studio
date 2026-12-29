import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { normalizeNodeType, redactSensitive } from '@dsh-workflow/core'
import { recordingInputPaths } from '@dsh-workflow/shared'
import { StudioError } from '@dsh-workflow/server'
import { z } from 'zod'
import { codexAvailable } from './skill-hosts.js'
import { claudeAvailable } from './skill-claude.js'
import { conflicts, naming, syncPackages } from './skill-package.js'
import { createSkillBroker } from './skill-runner.js'

const uuid = z.string().uuid()
const version = z.number().int().positive()
const slug = z
  .string()
  .max(50)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const records = z.array(
  z.object({
    scope: z
      .string()
      .regex(/^(user|project:[0-9a-f]{64})$/)
      .default('user'),
    owner: z.string().regex(/^[0-9a-f]{64}$/),
    kind: z.enum(['workflow', 'browser']),
    id: uuid,
    version,
    name: z.string(),
    target: z.enum(['dsh', 'claude', 'codex']),
    key: uuid,
    command: z.string(),
    slug,
    display: z.string().regex(/^[\p{L}\p{N}_-]+$/u),
    alias: slug.optional(),
    children: z.array(z.object({ id: uuid, version })),
  }),
)
const idFor = (item) => item.kind + ':' + item.id
const failed = (message) => {
  throw Object.assign(Error(message), { publicMessage: message })
}
const changed = '工作流、子流程或录制已更改，请回到工作台更新 Skill。'
const stale = (entry, versions) =>
  entry.version !== versions.get(idFor(entry)) ||
  entry.children.some((child) => child.version !== versions.get('workflow:' + child.id))

function dependent({ recording }) {
  const first = recording.steps[0]
  return !(recording.initialUrl || (['navigate', 'open'].includes(first?.operation) && first.url))
}

function restricted({ recording }) {
  return recording.steps.some((s) => s.sensitive || s.value === '[REDACTED]')
}

// Only a registered local DSH workspace can be selected. Pin the resolved path
// into the opaque ID so a moved workspace or retargeted link requires reselection.
async function scopesFor(services, signal = new AbortController().signal) {
  const scopes = new Map([['user', { id: 'user', name: '当前用户' }]])
  const workspaces = await services.workspaces?.list(signal).catch(() => undefined)
  signal.throwIfAborted()
  const userHome = await realpath(homedir()).catch(() => homedir())
  for (const item of workspaces?.items ?? []) {
    if (!item.path || !isAbsolute(item.path)) continue
    const path = await realpath(item.path).catch(() => null)
    if (
      !path ||
      dirname(path) === path ||
      path === userHome ||
      !(await stat(path).catch(() => null))?.isDirectory()
    )
      continue
    const id = 'project:' + createHash('sha256').update(path).digest('hex')
    scopes.set(id, { id, name: item.title || path, path })
  }
  return scopes
}

function resolveScope(scopes, id) {
  const scope = scopes.get(id)
  if (!scope) throw new StudioError(409, 'SKILL_SCOPE_GONE', '项目已移动或移出 DSH，请重新选择项目。')
  return scope
}

async function dependencies(services, flow) {
  const children = new Map()
  const pending = new Set()
  async function visit({ id, definition }) {
    pending.add(id)
    for (const node of definition.nodes) {
      if (normalizeNodeType(node.type) !== 'subworkflow') continue
      const key = node.config.workflowId
      if (pending.has(key)) throw Error('请先解除子工作流循环引用。')
      if (children.has(key)) continue
      const child = await services.workflows.get(key)
      children.set(key, { id: child.id, version: child.version })
      await visit(child)
    }
    pending.delete(id)
  }
  await visit(flow)
  return [...children.values()]
}

async function source(services, item) {
  if (item.kind === 'browser') {
    const script = services.browserScripts.getBrowserScript(item.id)
    if (!script || script.version !== item.version) failed(changed)
    if (dependent(script)) failed('录制依赖前序页面，请设置起始 URL 或安装完整工作流。')
    if (restricted(script)) failed('此录制包含敏感输入，请通过绑定凭据的工作流运行。')
    return {
      name: script.name,
      children: [],
      inputHint: { type: 'object', fields: recordingInputPaths(script.recording.steps) },
      recording: script.recording,
      steps: script.recording.steps.map((s) => s.operation),
    }
  }
  const flow = await services.workflows.get(item.id)
  if (flow.version !== item.version) failed(changed)
  const example = flow.definition.exampleInput
  return {
    name: flow.definition.name,
    inputHint:
      example == null
        ? undefined
        : Array.isArray(example)
          ? { type: 'array' }
          : typeof example === 'object'
            ? { type: 'object', keys: Object.keys(example).slice(0, 30) }
            : { type: typeof example },
    children: await dependencies(services, flow),
    steps: flow.definition.nodes.map((n) => normalizeNodeType(n.type)),
  }
}

function result(run) {
  const { id: runId, state, output, error } = run
  return redactSensitive({ runId, state, output, error })
}

// The runner can select only a live registration. Neither IDs nor actions from
// the caller can redirect it to another workflow or a different recording.
async function execute(services, entry, { action, input, runId }) {
  if (!entry) failed('Skill 已移除或更新。请重新加载客户端中的命令。')
  const { id, kind, version } = entry
  if (action === 'status') {
    if (kind !== 'workflow') failed('浏览器录制不支持查询工作流状态。')
    const run = await services.runs.get(runId)
    if (run.workflowId !== id || run.workflowVersion !== version || run.batchId !== entry.key)
      failed('找不到此 Skill 的执行记录。')
    return result(run)
  }
  const current = await source(services, entry).catch(() => failed(changed))
  if (JSON.stringify(current.children) !== JSON.stringify(entry.children)) failed(changed)
  if (action === 'describe')
    return {
      kind,
      name: current.name,
      version,
      steps: current.steps,
      command: entry.command,
      inputHint: current.inputHint,
    }
  if (action !== 'run') failed('未知 Skill 操作。')
  if (kind === 'browser') {
    if (!services.browser?.replay) failed('请在 DSH 中启用浏览器录制与回放。')
    const replay = await services.browser.replay({ steps: current.recording, input })
    return redactSensitive({
      state: replay.status,
      stepsExecuted: replay.stepsExecuted,
      output: replay.results.flatMap((step) => (typeof step.text === 'string' ? [step.text] : [])),
    })
  }
  let run = await services.workflows.run(id, {
    expectedVersion: version,
    input: input ?? null,
    confirmRisk: true,
    batchId: entry.key,
  })
  const deadline = Date.now() + 15000
  while (['CREATED', 'QUEUED', 'RUNNING'].includes(run.state) && Date.now() < deadline) {
    await delay(200)
    run = await services.runs.get(run.id)
  }
  return result(run)
}

function lock(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const file = join(root, 'install.lock')
  const acquire = () => writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 })
  try {
    acquire()
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const pid = Number(readFileSync(file, 'utf8'))
    try {
      process.kill(pid, 0)
    } catch (err) {
      if (err.code === 'ESRCH') {
        rmSync(file)
        acquire()
        return () => rmSync(file, { force: true })
      }
    }
    throw new StudioError(409, 'SKILLS_BUSY', '本机正在同步其他 Skill，请稍后重试。')
  }
  return () => rmSync(file, { force: true })
}

export function createManagedSkills({
  database,
  root = process.env.DSH_WORKFLOW_SKILLS_HOME || join(homedir(), '.dsh', 'workflow-studio', 'skills'),
}) {
  root = resolve(root)
  const owner = createHash('sha256')
    .update(database === ':memory:' ? randomUUID() : resolve(database))
    .digest('hex')
  const path = join(root, 'registry.json')
  const mine = (entry) => entry.owner === owner
  let services
  function read() {
    if (!existsSync(path)) return []
    try {
      return records.parse(JSON.parse(readFileSync(path, 'utf8')))
    } catch {
      throw new StudioError(500, 'SKILL_REGISTRY', '本机 Skill 清单损坏，请检查 registry.json。')
    }
  }
  function save(entries) {
    const temp = path + '.' + randomUUID()
    try {
      writeFileSync(temp, JSON.stringify(records.parse(entries)), { flag: 'wx', mode: 0o600 })
      renameSync(temp, path)
    } finally {
      rmSync(temp, { force: true })
    }
  }
  const broker = createSkillBroker({
    endpoint: join(root, 'run', owner + '.json'),
    invoke: async (request) => {
      const entry = read().find((e) => mine(e) && e.key === request.key)
      if (entry && entry.scope !== 'user' && !(await scopesFor(services)).has(entry.scope))
        failed('请先在 DSH 中重新打开安装此命令的项目。')
      return execute(services, entry, request)
    },
  })
  async function list(scope = 'user', signal) {
    const scopes = await scopesFor(services, signal)
    const project = resolveScope(scopes, scope).path
    const entries = read().filter((e) => mine(e) && e.scope === scope)
    if (entries.length) await broker.start()
    const items = new Map()
    for (const { id, name, version } of await services.workflows.outlines())
      items.set('workflow:' + id, { kind: 'workflow', id, name, version, targets: {} })
    for (const script of services.browserScripts?.listBrowserScripts() ?? []) {
      const { id, name, version } = script
      const current = services.browserScripts.getBrowserScript(id, version)
      items.set('browser:' + id, {
        kind: 'browser',
        id,
        name,
        version,
        targets: {},
        dependent: dependent(current),
        restricted: restricted(current),
      })
    }
    const versions = new Map([...items].map(([key, value]) => [key, value.version]))
    for (const entry of entries) {
      const { id, kind, name, version, target, command } = entry
      const key = idFor(entry)
      if (!items.has(key)) items.set(key, { id, kind, name, version, targets: {}, missing: true })
      items.get(key).targets[target] = { command, version, stale: stale(entry, versions) }
    }
    const [codex, claude] = await Promise.all([codexAvailable(), claudeAvailable()])
    return {
      scope,
      scopes: [...scopes.values()],
      items: [...items.values()],
      targets: [
        { id: 'dsh', name: 'DSH', available: true },
        {
          id: 'claude',
          name: 'Claude Code',
          available: !!project || claude || entries.some((e) => e.target === 'claude'),
          reason: project || claude ? undefined : '未检测到 Claude Code，请安装或设置 CLAUDE_CODE_EXECUTABLE。',
        },
        {
          id: 'codex',
          name: 'Codex',
          available: !!project || codex,
          reason: project || codex ? undefined : '未检测到 Codex CLI，请安装或设置 CODEX_PATH。',
        },
      ],
    }
  }
  async function update({ scope = 'user', action, items, targets }, signal) {
    const project = resolveScope(await scopesFor(services, signal), scope).path
    const directory = project ? join(root, 'scopes', scope.slice('project:'.length)) : root
    const inScope = (e) => e.scope === scope
    const release = lock(root)
    const results = []
    try {
      let before = read()
      const selected = new Set(items.map(idFor))
      if (action === 'install') await broker.start()
      for (const target of targets) {
        signal?.throwIfAborted()
        const replace = (e) => inScope(e) && mine(e) && e.target === target && selected.has(idFor(e))
        const after = before.filter((e) => !replace(e))
        if (action === 'remove' && after.length === before.length) {
          results.push({ target, ok: true, message: '所选命令已移除。' })
          continue
        }
        try {
          if (action === 'install') {
            const oldItems = new Map(before.filter(replace).map((e) => [idFor(e), e]))
            // Reserve prior names before allocating automatic names for new items.
            const ordered = [...items].sort(
              (a, b) => Number(oldItems.has(idFor(b))) - Number(oldItems.has(idFor(a))),
            )
            for (const item of ordered) {
              const { id, kind, version, alias } = item
              const { name, children } = await source(services, item)
              const old = oldItems.get(idFor(item))
              const siblings = after.filter(
                (e) => e.target === target && e.kind === kind && (!project || e.scope === 'user' || inScope(e)),
              )
              const names =
                old && !alias
                  ? { slug: old.slug, display: old.display, command: old.command, alias: old.alias }
                  : naming({ id, kind, name }, target, alias, siblings, project)
              if (conflicts(names, siblings)) throw Error('所选命令名称重复。请为其中一项设置别名。')
              after.push({ scope, owner, kind, id, name, version, children, target, ...names, key: randomUUID() })
            }
          }
          const message = await syncPackages({
            root: directory,
            home: root,
            project,
            target,
            before: before.filter(inScope),
            after: after.filter(inScope),
            signal,
            commit: () => save(after),
          })
          before = after
          results.push({ target, ok: true, message })
        } catch (error) {
          signal?.throwIfAborted()
          results.push({
            target,
            ok: false,
            message:
              error.publicMessage || (error.code ? '无法同步，请检查来源、客户端和目录权限。' : error.message),
          })
        }
      }
    } finally {
      release()
    }
    if (!read().some(mine)) await broker.close()
    return { ...(await list(scope, signal)), results }
  }
  return {
    attach(value) {
      services = value
      // A damaged registration must not prevent the rest of Studio starting.
      if (existsSync(path))
        void Promise.resolve()
          .then(() => read().some(mine) && broker.start())
          .catch(() => {})
    },
    list,
    update,
    close: () => broker.close(),
  }
}
