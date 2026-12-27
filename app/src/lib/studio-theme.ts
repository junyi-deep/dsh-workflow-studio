import { useStudioStore } from './studio-store'

// frameElement is null for top-level windows and cross-origin parents.
const frame = window.__DSH_WORKFLOW_HOSTED__ ? window.frameElement : null
export const followsDshTheme = !!frame

// Read the resolved values on the frame. This includes overrides applied by
// style plugins on the DSH body or a containing panel, without copying their CSS.
const hostTokens = {
  '--yi-canvas': '--dsw-alias-bg-base',
  '--yi-panel': '--dsw-alias-bg-layer-1',
  '--yi-rail': '--dsw-specific-sidebar-fill',
  '--yi-hover': '--dsw-alias-interactive-bg-hover-solid',
  '--yi-ink': '--dsw-alias-label-primary',
  '--yi-muted': '--dsw-alias-label-secondary',
  '--yi-line': '--dsw-alias-border-l2',
  '--yi-control-border': '--dsw-alias-border-l4',
  '--yi-accent': '--dsw-alias-button-primary-fill',
  '--yi-accent-hover': '--dsw-alias-button-primary-hover',
  '--yi-on-accent': '--dsw-alias-label-primary-foreground',
  '--yi-accent-soft': '--dsw-alias-appearance-selected-fill',
  '--yi-brand': '--dsw-alias-link',
  '--yi-focus': '--dsw-alias-state-business-primary',
  '--yi-state-success': '--dsw-alias-state-success-primary',
  '--yi-state-danger': '--dsw-alias-state-error-primary',
  '--yi-state-warning': '--dsw-alias-state-warn-label',
  '--yi-tooltip-bg': '--dsw-alias-tooltip-bg',
  '--yi-tooltip-ink': '--dsw-alias-tooltip-label',
  '--yi-chart-muted': '--dsw-alias-chart-system',
  '--yi-chart-tools': '--dsw-alias-chart-tools',
  '--yi-font-body': '--dsw-font-family',
  '--yi-font-code': '--ds-font-family-code',
  '--yi-font-size': '--dsh-content-font-size',
  '--yi-radius-control': '--dsw-radius-sm',
  '--yi-radius-panel': '--dsw-radius-md',
  '--yi-radius-dialog': '--dsw-radius-lg',
}

export function connectStudioTheme() {
  const root = document.documentElement
  const host = frame?.ownerDocument
  const system = matchMedia('(prefers-color-scheme: dark)')
  function apply() {
    const { theme, resolvedTheme } = useStudioStore.getState()
    const dark = host
      ? host.body.hasAttribute('data-ds-dark-theme') || host.documentElement.style.colorScheme === 'dark'
      : theme === 'dark' || (theme === 'system' && system.matches)
    const next = dark ? 'dark' : 'light'
    const source = host ? 'dsh' : theme
    if (root.dataset.themeSource !== source) root.dataset.themeSource = source
    if (root.dataset.theme !== next) root.dataset.theme = next
    if (frame) {
      const style = window.parent.getComputedStyle(frame)
      for (const [local, token] of Object.entries(hostTokens)) {
        const value = style.getPropertyValue(token).trim()
        if (root.style.getPropertyValue(local) !== value) root.style.setProperty(local, value)
      }
    }
    if (resolvedTheme !== next) useStudioStore.setState({ resolvedTheme: next })
  }

  apply()
  system.addEventListener('change', apply)
  const unsubscribe = useStudioStore.subscribe((state, previous) => {
    if (state.theme !== previous.theme) apply()
  })
  const observer = new MutationObserver(apply)
  if (host) {
    observer.observe(host.documentElement, { attributes: true })
    observer.observe(host.body, { attributes: true })
    observer.observe(host.head, { childList: true, subtree: true, characterData: true, attributes: true })
    host.head.addEventListener('load', apply, true)
  }
  function disconnect() {
    window.removeEventListener('pagehide', onPageHide)
    observer.disconnect()
    host?.head.removeEventListener('load', apply, true)
    system.removeEventListener('change', apply)
    unsubscribe()
  }
  // Closing the DSH panel removes its iframe while the host document lives on.
  function onPageHide(event: PageTransitionEvent) {
    if (!event.persisted) disconnect()
  }
  window.addEventListener('pagehide', onPageHide)
  return disconnect
}
