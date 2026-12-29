import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import {
  access,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const descriptions = new Map([
  ['dws-workflow', 'Workflow Studio · 工作流'],
  ['dws-browser', 'Workflow Studio · 浏览器自动化'],
])
const linkType = process.platform === 'win32' ? 'junction' : 'dir'

async function info(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

// Ownership is the exact link target, even while the caller swaps a snapshot.
// A similarly named directory, or a link to another profile, belongs to its owner.
async function ownership({ link, dir }) {
  const entry = await info(link)
  if (!entry) return 'absent'
  if (entry.isSymbolicLink()) {
    const actual = resolve(dirname(link), await readlink(link))
    if (relative(actual, dir) === '') return 'managed'
  }
  return 'other'
}

async function manifest({ dir, name }) {
  if (!(await info(dir))?.isDirectory() || !(await info(join(dir, 'skills')))?.isDirectory())
    throw new Error('Claude Code 的技能目录不完整。')
  const folder = join(dir, '.claude-plugin')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  if (!(await info(folder))?.isDirectory()) throw new Error('Claude Code 插件元数据目录无效。')
  const file = join(folder, 'plugin.json')
  const data = JSON.stringify({ name, version: '1.0.0', description: descriptions.get(name) }, null, 2) + '\n'
  const existing = await info(file)
  if (!existing) await writeFile(file, data, { flag: 'wx', mode: 0o600 })
  else if (!existing.isFile() || (await readFile(file, 'utf8')) !== data)
    throw new Error('Claude Code 插件清单已被其他程序修改，未覆盖。')
}

function cliPath() {
  return [process.env.PATH, join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
    .filter(Boolean)
    .join(delimiter)
}

async function claudePath() {
  const override = process.env.CLAUDE_CODE_EXECUTABLE
  const candidates =
    override && override !== 'claude'
      ? [override]
      : cliPath()
          .split(delimiter)
          .filter(isAbsolute)
          .map((dir) => join(dir, process.platform === 'win32' ? 'claude.exe' : 'claude'))
  for (const path of candidates) {
    if (!isAbsolute(path)) continue
    try {
      await access(path, constants.X_OK)
      return path
    } catch {}
  }
}

export async function claudeAvailable() {
  return !!(await claudePath())
}

// Use the CLI only for local discovery. No marketplace, installation command,
// credential, prompt or session is needed for a skills-directory plugin.
async function registry(config, signal) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (
      /^(?:USER|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|LANG|LC_ALL|TMPDIR|TEMP|TMP|SystemRoot|PATHEXT)$/i.test(key)
    )
      env[key] = value
  }
  env.PATH = cliPath()
  env.CLAUDE_CONFIG_DIR = config
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  env.DISABLE_AUTOUPDATER = '1'
  const executable = await claudePath()
  if (!executable) throw new Error('未找到本机 Claude Code，请检查安装路径。')
  try {
    const { stdout } = await exec(executable, ['plugin', 'list', '--json'], {
      cwd: config,
      env,
      signal,
      timeout: 12000,
      killSignal: 'SIGKILL',
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    })
    const plugins = JSON.parse(stdout)
    if (!Array.isArray(plugins)) throw new Error()
    return plugins
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code === 'ENOENT') throw new Error('未找到本机 Claude Code，请检查安装路径。')
    if (error.killed) throw new Error('检查 Claude Code 插件列表超时。')
    throw new Error('无法读取 Claude Code 的本机插件列表，请检查命令行版本和配置。')
  }
}

function checkGroups(root, groups, signal) {
  const seen = new Set()
  for (const group of groups) {
    signal?.throwIfAborted()
    const { name, count, dir } = group
    if (
      !descriptions.has(name) ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      !isAbsolute(dir) ||
      relative(resolve(root, 'plugins', 'claude', name), dir) !== '' ||
      seen.has(name)
    )
      throw new Error('Claude Code 插件名称或路径无效。')
    seen.add(name)
  }
}

async function planLink(folder, { name, count, dir }) {
  const entry = { name, count, dir, link: join(folder, name) }
  const owner = await ownership(entry)
  if (owner === 'other' && count) throw new Error('Claude Code 已存在同名技能或插件 ' + name + '，未覆盖。')
  return { ...entry, owner }
}

async function applyLinks(plans, signal, verify) {
  const undo = []
  try {
    for (const entry of plans) {
      signal?.throwIfAborted()
      const { link, dir, count, owner } = entry
      if (count && owner === 'absent') {
        await symlink(dir, link, linkType)
        undo.push(async () => {
          if ((await ownership(entry)) === 'managed') await unlink(link)
        })
      } else if (!count && owner === 'managed') {
        if ((await ownership(entry)) !== 'managed') throw new Error('Claude Code 插件目录已发生变化。')
        await unlink(link)
        undo.push(() => symlink(dir, link, linkType))
      }
    }
    await verify?.()
    signal?.throwIfAborted()
  } catch (error) {
    for (const restore of undo.reverse()) await restore()
    throw error
  }
}

const userConfig = () => resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'))

// The caller owns and restores snapshots under root/plugins/claude. Only links
// under the user's Claude configuration are added or removed here.
export async function syncClaudeSkills({ root, groups, signal }) {
  checkGroups(root, groups, signal)
  const config = userConfig()
  const folder = join(config, 'skills')
  const plans = await Promise.all(groups.map((group) => planLink(folder, group)))
  const installed = plans.filter((p) => p.count > 0)
  if (installed.length) {
    for (const entry of installed) await manifest(entry)
    await mkdir(folder, { recursive: true, mode: 0o700 })
  }
  await applyLinks(plans, signal, async () => {
    if (!installed.length) return
    const plugins = await registry(config, signal)
    for (const { name } of installed) {
      const matching = plugins.filter((p) => p.id?.split('@')[0] === name)
      if (matching.some((p) => p.id !== name + '@skills-dir'))
        throw new Error('Claude Code 已通过其他来源安装 ' + name + '，未覆盖。')
      if (!matching.length) throw new Error('Claude Code 未加载 ' + name + '，请检查版本和技能目录插件策略。')
      if (!matching[0].enabled) throw new Error('请先在 Claude Code 启用 ' + name + '@skills-dir。')
    }
  })
}

async function projectSkillsFolder(project, create) {
  if (!isAbsolute(project) || !(await info(project))?.isDirectory()) throw Error('Claude Code 项目目录无效。')
  const config = join(await realpath(project), '.claude')
  const folder = join(config, 'skills')
  // Never use mkdir({ recursive: true }) through a project's .claude link.
  for (const [path, global] of [
    [config, userConfig()],
    [folder, join(userConfig(), 'skills')],
  ]) {
    const existing = await info(path)
    if (existing && !existing.isDirectory()) throw Error('Claude Code 项目技能目录不能使用符号链接或普通文件。')
    const userPath = (await info(global)) ? await realpath(global) : global
    if (!relative(userPath, path)) throw Error('项目技能目录与 Claude Code 用户目录相同，请选择其他项目。')
    if (!existing) {
      if (!create) return
      await mkdir(path, { mode: 0o700 })
    }
  }
  return folder
}

// An identically named user plugin shadows an entire project plugin in Claude
// Code. Link each project skill separately, with the namespace in its YAML name.
export async function syncProjectClaudeSkills({ root, groups, project, signal }) {
  checkGroups(root, groups, signal)
  const installing = groups.some((g) => g.count)
  const folder = await projectSkillsFolder(project, installing)
  if (!folder) return { message: '项目中没有已安装的 Claude Code 技能。' }
  const current = await readdir(folder)
  const plans = []
  for (const { name, dir, count } of groups) {
    const source = join(dir, 'skills')
    const prefix = name + '-'
    const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
    if (count && (!(await info(dir))?.isDirectory() || !(await info(source))?.isDirectory()))
      throw Error('Claude Code 的技能目录不完整。')
    const entries = count ? await readdir(source, { withFileTypes: true }) : []
    if (entries.length !== count || entries.some((e) => !e.isDirectory() || !slug.test(e.name)))
      throw Error('Claude Code 项目技能名称或数量无效。')
    const wanted = new Set(entries.map((e) => prefix + e.name))
    const old = current.filter((n) => n.startsWith(prefix) && slug.test(n.slice(prefix.length)))
    for (const item of new Set([...wanted, ...old])) {
      const path = join(source, item.slice(prefix.length))
      const plan = await planLink(folder, { name: item, count: wanted.has(item) ? 1 : 0, dir: path })
      plans.push(plan)
    }
  }
  await applyLinks(plans, signal)
  return {
    message: installing
      ? '已同步至项目。请在此项目中打开 Claude Code 并输入 / 选择技能。'
      : '已移除项目中的 Claude Code 技能。',
  }
}
