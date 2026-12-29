// Agent Bridge is optional. Inspect only its advertised capability and exact
// session route, never provider credentials or native conversation content.
function service(ctx, key) {
  return typeof ctx.get === 'function' ? ctx.get(key, false) : ctx[key]
}

const engines = new Map([
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
  ['opencode', 'OpenCode'],
  ['pi', 'Pi'],
])

function bridgeService(ctx) {
  const bridge = service(ctx, 'agentBridgeV1')
  return bridge?.version === 1 ? bridge : undefined
}

export function routeLabel(ctx, provider) {
  if (!provider) return undefined
  if (!provider.startsWith('acp-')) return 'DSH'
  try {
    return engines.get(bridgeService(ctx)?.describe(provider)?.engine) || provider
  } catch {
    return provider
  }
}

export async function dispatchable(ctx, parent) {
  try {
    const { provider, model } = parent.model.current()
    if (!provider?.startsWith('acp-') || !model) return false
    const sid = parent.id
    function current() {
      const bound = parent.session?.requestHeader?.()?.config?.provider
      const selected = parent.model.current()
      return (
        (!bound || bound === provider) &&
        selected?.provider === provider &&
        selected.model === model &&
        service(ctx, 'agents')?.get?.(sid) === parent &&
        !service(ctx, 'workspaceRegistry')?.archivedSessionIds?.includes(sid) &&
        service(ctx, 'llm')
          ?.listProviders?.()
          .some((entry) => entry.id === provider)
      )
    }
    const bridge = bridgeService(ctx)
    if (!bridge?.describe(provider) || !current()) return false
    // The host can close or switch this session during the async health check.
    return (
      (await bridge.canDispatch(provider, sid)) === true && current() && !!bridgeService(ctx)?.describe(provider)
    )
  } catch {
    return false
  }
}
