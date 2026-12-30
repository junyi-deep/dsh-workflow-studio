import { routeLabel } from './bridge.js'
// Use the same durable workspace membership and activation path as the DSH
// sidebar. Never infer ownership from a title, a cwd string or a live Agent.
function service(ctx, key) {
  return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key]
}

function ordinary(header) {
  return !['subagent', 'side'].includes(header?.origin) && !(header?.delegationDepth > 0)
}

function mainDirectory(registry, workspace) {
  // 0.3 exposes path on Workspace. In 0.4 only the environment owns its directories.
  if (!workspace.defaultEnvironmentId) return workspace.path
  try {
    return registry.environments?.mainDirectory?.(workspace.defaultEnvironmentId)
  } catch {
    // A removed environment must not hide the other workspaces or yield a stale path.
    return undefined
  }
}

export function createDshWorkspaces(ctx) {
  const registry = () => service(ctx, 'workspaceRegistry')
  const sessions = () => service(ctx, 'sessionController')
  function available() {
    const current = sessions()
    return (
      typeof registry()?.list === 'function' &&
      typeof current?.create === 'function' &&
      typeof current?.rename === 'function'
    )
  }
  function members(workspace) {
    const excluded = new Set(registry().archivedSessionIds ?? [])
    const headers = new Map((workspace.getSessionHeaders?.() ?? []).map((h) => [h.id, h]))
    return workspace.sessionIds.filter((id) => !excluded.has(id) && ordinary(headers.get(id)))
  }
  async function list(signal) {
    if (!available()) return []
    const controller = sessions()
    const names = new Map()
    const providers = new Map()
    // The list projection contains titles even for persisted, inactive sessions.
    // Never request chat history to populate the picker.
    if (typeof controller.list === 'function') {
      try {
        const summaries = await controller.list({}, signal)
        for (const item of summaries.items) {
          const values = item.projections?.values
          const title = typeof values?.title === 'string' ? values.title : values?.title?.title
          providers.set(item.sessionId, values?.modelSelection?.next?.provider)
          if (typeof title === 'string' && title) names.set(item.sessionId, title)
        }
      } catch {
        signal.throwIfAborted()
        // Hosts without a projection cache can still provide registry metadata.
      }
    }
    const host = registry()
    return host.list().map((workspace) => {
      const path = mainDirectory(host, workspace)
      return {
        id: workspace.id,
        title: workspace.title || path || workspace.id,
        path,
        sessions: members(workspace).map((id) => {
          const agent = service(ctx, 'agents')?.get?.(id)
          const live = agent?.session && service(ctx, 'sessionTitle')?.get?.(agent.session)?.title
          const provider = agent?.model?.current?.()?.provider || providers.get(id)
          return { id, title: live || names.get(id) || id, engine: routeLabel(ctx, provider) }
        }),
      }
    })
  }
  function has(workspaceId, sessionId) {
    // An empty key delegates workspace selection to DSH for designer sessions.
    if (!workspaceId) return !sessionId || !registry().archivedSessionIds?.includes(sessionId)
    const space = registry()?.get?.(workspaceId)
    return !!space && (!sessionId || members(space).includes(sessionId))
  }
  async function activate(workspaceId, sessionId) {
    if (!has(workspaceId, sessionId)) throw Error('工作区或会话已不可用。')
    const active = service(ctx, 'agents')?.get?.(sessionId)
    // create({sessionId}) can mint a different blank conversation. A stored
    // binding must be resumed by exact identity, including after host restarts.
    const agent = active ?? (await sessions().resolveAgent?.(sessionId))?.agent
    if (
      !agent?.session ||
      agent.id !== sessionId ||
      !ordinary(agent.session.header) ||
      !has(workspaceId, sessionId)
    )
      throw Error('无法恢复所选 DSH 主会话，请在宿主打开后重试。')
  }
  return {
    available,
    list,
    has,
    activate,
    async create(workspaceId) {
      const result = await sessions().create(workspaceId ? { workspaceId } : {})
      if (!result?.sessionId) throw Error('未获取到 DSH 会话。')
      return result.sessionId
    },
    async rename(sessionId, title) {
      await sessions().rename({ sessionId, title })
    },
  }
}
