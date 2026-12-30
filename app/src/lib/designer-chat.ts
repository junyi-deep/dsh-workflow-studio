export type Quote = (text: string, summary: { label: string; title: string; body: string }) => boolean

// Keep the native editor in the host document so DSH owns its styles, focus,
// menus and keyboard shortcuts. Reserve its rectangle inside the canvas panel.
export function attachDesignerChat(
  anchor: HTMLElement,
  sessionId: string,
  signal: AbortSignal,
  handlers: {
    ready: (quote: Quote) => void
    fail: () => void
    requestId: () => string | undefined
    propose: (id: string, proposal: unknown) => void
  },
) {
  const frame = window.frameElement
  if (!frame || signal.aborted) return handlers.fail()
  const doc = frame.ownerDocument
  const mount = doc.createElement('div')
  mount.className = 'workflow-native-chat'
  mount.style.cssText =
    'position:fixed;overflow:hidden;min-width:0;min-height:0;background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-primary,CanvasText)'
  frame.parentElement!.appendChild(mount)
  function place() {
    const outer = frame!.getBoundingClientRect(),
      r = anchor.getBoundingClientRect()
    const visible =
      outer.width &&
      r.width &&
      r.height &&
      !document.querySelector('dialog[open],[role="dialog"][data-state="open"]')
    Object.assign(mount.style, {
      display: visible ? 'flex' : 'none',
      left: outer.left + r.left + 'px',
      top: outer.top + r.top + 'px',
      width: r.width + 'px',
      height: r.height + 'px',
    })
  }
  const observer = new ResizeObserver(place)
  observer.observe(frame)
  observer.observe(anchor)
  const dialogs = new MutationObserver(place)
  dialogs.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['open', 'data-state'],
  })
  window.addEventListener('scroll', place, { capture: true, signal })
  place()
  signal.addEventListener(
    'abort',
    () => {
      observer.disconnect()
      dialogs.disconnect()
      mount.remove()
    },
    { once: true },
  )
  const event = new CustomEvent('workflow-designer-chat', {
    cancelable: true,
    detail: { ...handlers, sessionId, mount, signal },
  })
  if (frame.dispatchEvent(event)) handlers.fail()
}
