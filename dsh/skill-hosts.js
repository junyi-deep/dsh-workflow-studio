import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const marker = '.dws-skill.json'
const market = 'dws-studio'
const names = new Set(['dws-workflow', 'dws-browser'])
const slashName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const json = (value) => JSON.stringify(value, null, 2) + '\n'

async function stat(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function ensureDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await lstat(path)).isDirectory()) throw Error('安装目录不是普通目录，已停止同步。')
}

function checkGroups(root, groups, target) {
  const seen = new Set()
  for (const group of groups) {
    if (
      !names.has(group.name) ||
      seen.has(group.name) ||
      !Number.isSafeInteger(group.count) ||
      group.count < 0 ||
      resolve(group.dir) !== resolve(root, 'plugins', target, group.name)
    )
      throw Error('Skill 分组目录不正确。')
    seen.add(group.name)
  }
  if (seen.size !== names.size) throw Error('需要提供完整的工作流和录制分组。')
}

// Refuse symlinks or edits in a previously installed skill. Only directories
// carrying our inventory marker and unchanged content can be retired automatically.
async function fingerprint(root) {
  const hash = createHash('sha256')
  async function visit(dir, prefix) {
    for (const name of (await readdir(dir)).sort()) {
      if (!prefix && name === marker) continue
      const path = join(dir, name)
      const entry = await lstat(path)
      const id = prefix + '/' + name
      if (entry.isDirectory()) {
        hash.update(json([id, 'directory']))
        await visit(path, id)
      } else if (entry.isFile()) {
        const data = await readFile(path)
        hash.update(json([id, data.length])).update(data)
      } else throw Error('不能安装或替换含符号链接等特殊文件的 Skill。')
    }
  }
  if (!(await lstat(root)).isDirectory()) throw Error('Skill 路径不是普通目录。')
  await visit(root, '')
  return hash.digest('hex')
}

async function skillNames(group) {
  if (!group.count) return []
  const folder = join(group.dir, 'skills')
  if (!(await lstat(folder)).isDirectory()) throw Error('技能包目录不可用。')
  const entries = await readdir(folder)
  if (entries.length !== group.count || entries.some((name) => !slashName.test(name)))
    throw Error('技能数量或命令名不合法。')
  return entries
}

async function owned(path, owner, name) {
  if (!(await stat(path))?.isDirectory()) return false
  const file = join(path, marker)
  if (!(await stat(file))?.isFile()) return false
  let meta
  try {
    meta = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return false
  }
  if (meta?.owner !== owner || meta.name !== name) return false
  if (meta.hash !== (await fingerprint(path)))
    throw Error('技能 ' + name + ' 已在工作台外修改，请先备份并移出此目录。')
  return true
}

function dshHome() {
  const home = process.env.DSH_HOME?.trim() ? process.env.DSH_HOME : join(homedir(), '.dsh')
  if (home === '~') return homedir()
  return /^[~][\\/]/.test(home) ? join(homedir(), home.slice(2)) : resolve(home)
}

// DSH discovers only the nearest Git root (or the exact session cwd when
// there is no Git root). Never silently broaden a subdirectory's scope.
async function requireDshProjectRoot(project) {
  for (let dir = project; ; dir = dirname(dir)) {
    if (await stat(join(dir, '.git'))) {
      if (dir !== project) throw Error('DSH 仅从 Git 仓库根目录读取项目技能，请选择仓库根目录。')
      return
    }
    if (dir === dirname(dir)) return
  }
}

async function projectSkillsDir(project, target, install) {
  if (
    !project ||
    !isAbsolute(project) ||
    !(await stat(project))?.isDirectory() ||
    (await realpath(project)) !== resolve(project)
  )
    throw Error('项目目录不存在或路径已更改，请重新选择。')
  const home = target === 'dsh' ? dshHome() : resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))
  const folder = join(project, '.' + target)
  if (project === homedir() || home === folder || ((await stat(home)) && (await realpath(home)) === folder))
    throw Error('项目安装目录与用户级目录重叠，请选择其他项目。')
  if (target === 'dsh' && install) await requireDshProjectRoot(project)
  // Inspect each path component before descending. A repository may contain
  // links or junctions pointing at user-level skills or another project.
  const base = join(folder, 'skills')
  for (const path of [folder, base]) {
    if (!(await stat(path))) {
      if (!install) return
      await mkdir(path, { mode: 0o700 })
    }
    if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path)
      throw Error('项目技能目录不能是符号链接或目录联接。')
  }
  return base
}

// Both clients scan .agents/skills. Use each client's private project root
// so installing or removing one never exposes or invalidates the other.
export function syncProjectDshSkills(options) {
  return syncFlatSkills(options, 'dsh', true)
}

export function syncProjectCodexSkills(options) {
  return syncFlatSkills(options, 'codex', true)
}

export function syncDshSkills(options) {
  return syncFlatSkills(options, 'dsh', false)
}

async function syncFlatSkills({ root, groups, signal, project }, target, scoped) {
  signal?.throwIfAborted()
  checkGroups(root, groups, target)
  const client = target === 'dsh' ? 'DSH' : 'Codex'
  const base = scoped
    ? await projectSkillsDir(
        project,
        target,
        groups.some((g) => g.count),
      )
    : join(dshHome(), 'skills')
  if (!base) return { message: '当前项目未安装本工作台管理的 ' + client + ' 技能。' }
  if (!scoped) await ensureDirectory(base)
  const owner = resolve(root)
  const old = new Set()
  for (const name of await readdir(base)) {
    if (/^dws-(workflow|browser)-/.test(name) && (await owned(join(base, name), owner, name))) old.add(name)
  }
  const current = new Set()
  const stage = await mkdtemp(join(base, '.dws-staging-'))
  const applied = [],
    moved = []
  let keep = false
  try {
    for (const group of groups) {
      for (const slug of await skillNames(group)) {
        signal?.throwIfAborted()
        const name = group.name + '-' + slug
        if (!old.has(name) && ((await stat(join(base, name))) || (await stat(join(base, name + '.md')))))
          throw Error('已存在同名 ' + client + ' 技能 ' + name + '，请选择其他命令名。')
        const dir = join(stage, name)
        const source = join(group.dir, 'skills', slug)
        await fingerprint(source)
        await cp(source, dir, { recursive: true, force: false, errorOnExist: true })
        const path = join(dir, 'SKILL.md')
        const raw = await readFile(path, 'utf8')
        const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)?.[0]
        if (!header || !/^name:[^\r\n]+/m.test(header)) throw Error('技能缺少合法的名称字段。')
        // File-based skills need a flat command name. Preserve every other
        // field, including invocation policies, and the relative script links.
        await writeFile(path, header.replace(/^name:[^\r\n]+/m, 'name: ' + name) + raw.slice(header.length))
        await writeFile(join(dir, marker), json({ owner, name, hash: await fingerprint(dir) }), {
          flag: 'wx',
          mode: 0o600,
        })
        current.add(name)
      }
    }
    signal?.throwIfAborted()
    for (const name of old) {
      await rename(join(base, name), join(stage, 'previous-' + name))
      moved.push(name)
    }
    for (const name of current) {
      if (await stat(join(base, name))) throw Error(client + ' 安装目录出现同名技能，已停止同步。')
      await rename(join(stage, name), join(base, name))
      applied.push(name)
    }
  } catch (error) {
    keep = true
    for (const name of applied) await rename(join(base, name), join(stage, name))
    for (const name of moved) await rename(join(stage, 'previous-' + name), join(base, name))
    keep = false
    throw error
  } finally {
    if (!keep) await rm(stage, { recursive: true, force: true })
  }
  if (scoped)
    return {
      message: current.size
        ? '已同步至项目的 ' + client + ' 技能目录，请在该项目中新建会话使用。'
        : '已移除本工作台管理的 ' + client + ' 项目技能。',
    }
  return { message: current.size ? '已同步至 DSH。在会话中输入 / 选择技能。' : '已移除本工作台管理的 DSH 技能。' }
}

async function codexPath() {
  const override = process.env.CODEX_PATH
  const candidates = [
    ...(process.env.PATH ?? '').split(delimiter),
    join(homedir(), '.local', 'bin'),
    join(homedir(), '.codex', 'packages', 'standalone', 'current', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]
  const paths = override
    ? [override]
    : candidates.filter(isAbsolute).map((dir) => join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex'))
  for (const path of paths) {
    if (!isAbsolute(path)) continue
    try {
      await access(path, constants.X_OK)
      const bin = await realpath(path)
      if ((await lstat(bin)).isFile()) return path
    } catch {}
  }
}

export async function codexAvailable() {
  return !!(await codexPath())
}

function codexCommand(bin, cwd, signal) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (
      /^(?:PATH|USER|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|LANG|LC_ALL|TMPDIR|TEMP|TMP|SystemRoot|PATHEXT|CODEX_HOME)$/i.test(
        key,
      )
    )
      env[key] = value
  }
  return async (...args) => {
    signal?.throwIfAborted()
    // All source paths are local. Do not contact online catalogs or allow
    // a config entry of the same name to direct installation to a remote repo.
    const blocked = 'http://127.0.0.1:1'
    try {
      const { stdout } = await execute(bin, ['plugin', ...args, '--json'], {
        cwd,
        signal,
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...env,
          HTTP_PROXY: blocked,
          HTTPS_PROXY: blocked,
          ALL_PROXY: blocked,
          NO_PROXY: '',
          https_proxy: blocked,
          http_proxy: blocked,
          all_proxy: blocked,
          no_proxy: '',
        },
      })
      return JSON.parse(stdout)
    } catch (error) {
      signal?.throwIfAborted()
      if (error.killed) throw Error('Codex 插件命令超时。')
      throw Error('Codex 插件命令失败，请检查 CLI 版本、插件策略和本机配置权限。')
    }
  }
}

function marketplace(entries) {
  return {
    name: market,
    interface: { displayName: 'DSH Workflow Studio' },
    plugins: entries.map((name) => ({
      name,
      source: { source: 'local', path: './' + name },
      category: 'Productivity',
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    })),
  }
}

async function writeOwned(file, content, previous) {
  const entry = await stat(file)
  if (entry && (!entry.isFile() || entry.nlink !== 1 || (await readFile(file, 'utf8')) !== previous))
    throw Error('Codex 已有同名插件或手动修改的清单，已停止同步。')
  if (entry && previous === content) return
  await writeFile(file, content, { flag: entry ? 'w' : 'wx', mode: 0o600 })
}

// The Codex CLI replaces the entire version directory on a local plugin update.
// Protect even orphaned or manually edited caches that "plugin list" omits.
async function verifyCache(root) {
  let base = resolve(root, process.env.CODEX_HOME || join(homedir(), '.codex'))
  for (const key of ['plugins', 'cache', market]) {
    base = join(base, key)
    const entry = await stat(base)
    if (!entry) return
    if (!entry.isDirectory()) throw Error('Codex 插件缓存不是普通目录。')
  }
  for (const name of names) {
    const dir = join(base, name)
    const entry = await stat(dir)
    if (!entry) continue
    if (!entry.isDirectory()) throw Error('Codex 中有同名插件缓存，未覆盖。')
    for (const version of await readdir(dir)) {
      if (!(await owned(join(dir, version), resolve(root), name)))
        throw Error('Codex 中有其他来源的同名插件缓存，未覆盖。')
    }
  }
}

export async function syncCodexSkills({ root, groups, signal, onModify }) {
  signal?.throwIfAborted()
  checkGroups(root, groups, 'codex')
  const binary = await codexPath()
  if (!binary) throw Error('找不到 Codex CLI，请安装支持本地插件的版本或配置 CODEX_PATH。')
  const folder = resolve(root, 'plugins', 'codex')
  await ensureDirectory(folder)
  const dir = await realpath(folder)
  await verifyCache(root)
  const run = codexCommand(binary, resolve(root), signal)
  const index = join(dir, '.agents', 'plugins', 'marketplace.json')
  const { marketplaces } = await run('marketplace', 'list')
  const existing = marketplaces.find((m) => m.name === market)
  if (
    existing &&
    (existing.marketplaceSource?.sourceType !== 'local' ||
      resolve(existing.root) !== dir ||
      resolve(existing.marketplaceSource.source) !== dir)
  )
    throw Error('Codex 已配置其他来源的 dws-studio 市场，未修改。')
  const { installed } = await run('list')
  const active = groups.filter((g) => g.count)
  const current = installed.filter((p) => p.marketplaceName === market)
  if (
    current.some(
      (p) =>
        !existing || !names.has(p.name) || p.source?.source !== 'local' || p.source.path !== join(dir, p.name),
    ) ||
    installed.some((p) => p.marketplaceName !== market && active.some((g) => g.name === p.name))
  )
    throw Error('Codex 已安装其他来源的同名插件，未修改。')
  let previous
  if (await stat(index)) {
    if (!(await lstat(index)).isFile()) throw Error('Codex 市场清单不是普通文件。')
    previous = await readFile(index, 'utf8')
    const all = [...names]
    if (
      ![[], all, all.slice().reverse(), ...all.map((n) => [n])].some(
        (keys) => previous === json(marketplace(keys)),
      )
    )
      throw Error('Codex 市场清单已在工作台外修改，请先备份。')
  } else if (existing) throw Error('无法验证现有 Codex 市场的来源。')
  for (const g of active) {
    await fingerprint(g.dir)
    await skillNames(g)
    const dest = join(g.dir, '.codex-plugin')
    await ensureDirectory(dest)
    const title = g.name === 'dws-workflow' ? 'DWS 工作流' : 'DWS 浏览器自动化'
    const content = json({
      name: g.name,
      version: '1.0.0',
      description: title,
      skills: './skills/',
      interface: { displayName: title, shortDescription: title },
    })
    await writeOwned(join(dest, 'plugin.json'), content, content)
    const stamp = json({ owner: resolve(root), name: g.name, hash: await fingerprint(g.dir) })
    await writeOwned(join(g.dir, marker), stamp, stamp)
  }
  signal?.throwIfAborted()
  if (active.length || current.length || existing || previous) onModify?.()
  for (const p of current) if (!active.some((g) => g.name === p.name)) await run('remove', p.pluginId)
  if (active.length) {
    await ensureDirectory(join(dir, '.agents'))
    await ensureDirectory(dirname(index))
    await writeOwned(index, json(marketplace(active.map((g) => g.name))), previous)
    if (!existing) await run('marketplace', 'add', dir)
    for (const g of active) {
      const result = await run('add', g.name + '@' + market)
      if (result.pluginId !== g.name + '@' + market) throw Error('Codex 未确认安装请求。')
    }
    const verified = await run('list', '--marketplace', market)
    if (!active.every((g) => verified.installed.some((p) => p.name === g.name && p.enabled)))
      throw Error('Codex 未启用所选插件，请检查本机插件策略。')
  } else {
    if (existing) await run('marketplace', 'remove', market)
    if (previous) await rm(index)
  }
  return {
    message: active.length ? '已同步至 Codex。请在新会话选择插件内的技能。' : '已移除本工作台管理的 Codex 插件。',
  }
}
