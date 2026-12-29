import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdtemp, readFile, realpath, rmdir, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'

const provider = 'acp-claude'
const identity = { source: 'dsh-agent-bridge', engine: 'claude', provider }

async function claudeExecutable() {
  const explicit = process.env.CLAUDE_CODE_EXECUTABLE
  const dirs = [
    ...(process.env.PATH ?? '').split(delimiter),
    join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude'
  const paths = explicit ? [explicit] : dirs.filter(isAbsolute).map((dir) => join(dir, name))
  for (const file of paths) {
    if (!isAbsolute(file)) continue
    try {
      await access(file, constants.X_OK)
      if ((await stat(file)).isFile()) return await realpath(file)
    } catch {
      // The desktop host may have a shorter PATH than a login shell.
    }
  }
}

// agentBridgeV1 describes routes for DSH sessions. Pure text generation uses
// the same plugin's Claude ACP entry point, never an existing DSH conversation.
async function discover(ctx, bridgeRoot) {
  const profile = ctx?.get?.('profileContext', false)
  if (!bridgeRoot) {
    const bridge = ctx?.get?.('agentBridgeV1', false)
    if (bridge?.version !== 1 || bridge.describe(provider)?.engine !== 'claude')
      return { reason: '请在 DSH 中启用 dsh-agent-bridge 和 Claude Code 内核。' }
    if (!profile?.dir) return { reason: '无法定位当前 DSH 配置目录。' }
    bridgeRoot = join(profile.dir, 'node_modules', 'dsh-agent-bridge')
  }
  const manifest = join(bridgeRoot, 'package.json')
  const pkg = JSON.parse(await readFile(manifest, 'utf8'))
  const entry = join(bridgeRoot, 'lib', 'bridges', 'claude-agent-acp.js')
  if (pkg.name !== identity.source) return { reason: '请检查 dsh-agent-bridge 安装目录。' }
  await access(entry, constants.R_OK)
  const executable = await claudeExecutable()
  if (!executable) return { reason: '找不到本机 Claude Code，请检查安装或配置 CLAUDE_CODE_EXECUTABLE。' }
  const sdk = createRequire(manifest).resolve('@agentclientprotocol/sdk')
  return { entry, executable, sdk, version: pkg.version }
}

function environment(executable) {
  // Keep Claude Code's configured provider, user login, proxy and TLS settings.
  // Do not forward DSH's tokens, database keys or unrelated environment secrets.
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (
      /^(?:ANTHROPIC_.*|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_.*|USER|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PATH|LANG|LC_ALL|TMPDIR|TEMP|TMP|SystemRoot|PATHEXT|HTTPS?_PROXY|NO_PROXY|ALL_PROXY|NODE_EXTRA_CA_CERTS|NODE_USE_SYSTEM_CA|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(
        key,
      )
    )
      env[key] = value
  }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return {
    ...env,
    CLAUDE_CODE_EXECUTABLE: executable,
    CLAUDE_AGENT_ACP_PROTOCOL: 'v1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  }
}

async function turn(runtime, cwd, system, prompt, signal) {
  const acp = await import(pathToFileURL(runtime.sdk).href).catch(() => {
    throw new Error('无法加载 Agent Bridge 的 ACP 客户端，请检查插件版本。')
  })
  signal.throwIfAborted()
  let sessionId, connection
  let text = ''
  const refusal = new AbortController()
  const stop = AbortSignal.any([signal, refusal.signal])
  const deny = () => refusal.abort(new Error('Claude Code 请求了工具，已终止本次纯文本生成。'))
  const client = acp
    .client()
    .onRequest('session/request_permission', () => {
      deny()
      return { outcome: { outcome: 'cancelled' } }
    })
    .onNotification('session/update', ({ params }) => {
      if (!sessionId || params.sessionId !== sessionId || stop.aborted) return
      const update = params.update
      if (update.sessionUpdate === 'tool_call') return deny()
      if (update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text') return
      text += update.content.text
      if (text.length > 262144) refusal.abort(new Error('Claude Code 回复过长，请缩小任务范围。'))
    })
  const child = spawn(process.execPath, [runtime.entry], {
    cwd,
    env: environment(runtime.executable),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = new Promise((resolve) => child.once('close', resolve))
  const failed = () =>
    refusal.abort(new Error('Claude Code 连接中断，请检查 Agent Bridge 和 Claude Code 登录状态。'))
  child.on('error', failed)
  child.stdin.on('error', failed)
  const abort = () => {
    if (sessionId) connection.agent.notify('session/cancel', { sessionId }).catch(() => {})
    connection?.close(stop.reason)
  }
  try {
    const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))
    connection = client.connect(stream)
    stop.addEventListener('abort', abort, { once: true })
    const { agent } = connection
    const init = await agent.request('initialize', {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'dsh-workflow-studio', title: 'Workflow Studio', version: '1' },
    })
    if (init.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error('ACP 版本不匹配。')
    const session = await agent.request('session/new', {
      cwd,
      mcpServers: [],
      _meta: {
        disableBuiltInTools: true,
        systemPrompt: system,
        claudeCode: {
          options: {
            tools: [],
            skills: [],
            plugins: [],
            strictMcpConfig: true,
            allowDangerouslySkipPermissions: false,
            settingSources: ['user'],
            settings: { disableAllHooks: true, autoMemoryEnabled: false },
            persistSession: false,
            maxTurns: 1,
            promptSuggestions: false,
          },
        },
      },
    })
    sessionId = session.sessionId
    stop.throwIfAborted()
    // A leading slash has local command semantics in the Claude ACP adapter.
    const content = prompt.trimStart().startsWith('/') ? '任务内容\n' + prompt : prompt
    const result = await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: content }] })
    stop.throwIfAborted()
    if (result.stopReason !== 'end_turn' || !text.trim()) throw new Error('Claude Code 没有给出完整回复。')
    return text.trim()
  } catch (error) {
    stop.throwIfAborted()
    const message = String(error?.message)
    if (/401|not logged in|authenticate|login|auth required|invalid api key/i.test(message))
      throw new Error('请先在本机 Claude Code 登录并确认模型可用。')
    if (/429|rate.?limit|too many requests/i.test(message)) throw new Error('Claude Code 已触发限流，请稍后重试。')
    throw new Error(
      sessionId
        ? 'Claude Code 未能完成生成，请检查模型连接。'
        : 'Agent Bridge 无法启动 Claude Code 会话，请检查版本和登录状态。',
    )
  } finally {
    stop.removeEventListener('abort', abort)
    connection?.close()
    // EOF is the adapter's cross-platform shutdown signal. Allow it to release
    // its SDK child before escalating and wait for the stdio handles to close.
    child.stdin.end()
    const terminate = setTimeout(() => child.kill('SIGTERM'), 1000)
    const force = setTimeout(() => child.kill('SIGKILL'), 6000)
    await closed
    clearTimeout(terminate)
    clearTimeout(force)
  }
}

export function createClaudeBridge(ctx, { bridgeRoot, cwd, timeoutMs = 180000 } = {}) {
  const lifetime = new AbortController()
  const resolve = () =>
    discover(ctx, bridgeRoot).catch(() => ({
      reason: '无法加载 dsh-agent-bridge 的 Claude ACP 组件，请检查插件安装。',
    }))
  return {
    async status() {
      const { reason, version } = await resolve()
      const issue = lifetime.signal.aborted ? 'Claude Code 连接已关闭。' : reason
      return { ...identity, available: !issue, reason: issue, version }
    },
    async complete({ system, prompt, signal }) {
      const stop = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
      stop.throwIfAborted()
      if (typeof prompt !== 'string' || !prompt.trim() || typeof system !== 'string')
        throw new TypeError('Claude Code 需要文本格式的系统说明和任务。')
      const runtime = await resolve()
      if (runtime.reason) throw new Error(runtime.reason)
      const dir = cwd ?? (await mkdtemp(join(tmpdir(), 'workflow-studio-claude-')))
      try {
        return await turn(runtime, dir, system, prompt, stop)
      } finally {
        if (!cwd) await rmdir(dir).catch(() => {})
      }
    },
    close() {
      lifetime.abort()
    },
  }
}
