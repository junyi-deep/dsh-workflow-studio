import { useEffect } from 'react'

const targets =
  '[data-tip],button,a[href],[role="button"],[role="combobox"],[role="menuitem"],[role="option"],[role="tab"],[role="switch"],summary,select'
const flowTips: Record<string, string> = {
  'Zoom In': '放大画布',
  'Zoom Out': '缩小画布',
  'Fit View': '适应画布',
  'Toggle Interactivity': '切换画布锁定状态',
  Close: '关闭窗口',
  'Close toast': '关闭通知',
}

function control(target: EventTarget | null) {
  if (!(target instanceof Element)) return null
  const el = target.closest<HTMLElement>(targets)
  if (!el || el.hasAttribute('data-radix-tooltip-trigger')) return null
  if (
    !el.dataset.tip &&
    !el.querySelector('svg,img') &&
    !el.matches('select,summary,[role=menuitem],[role=option],[role=switch],[role=combobox],[aria-haspopup]')
  )
    return null
  return el
}

function hint(el: HTMLElement) {
  const label =
    el.getAttribute('aria-label') ||
    el.getAttribute('title') ||
    el.querySelector('svg title')?.textContent ||
    el.textContent?.trim() ||
    ''
  const text = flowTips[label] || label
  const tip =
    el.dataset.tip ||
    (el.matches('select,[role=combobox]')
      ? '选择' +
        (el.getAttribute('aria-label') || el.closest('label')?.querySelector('span')?.textContent || '选项')
      : el.matches('[role=option]')
        ? '选择「' + text + '」'
        : el.getAttribute('aria-haspopup') === 'menu'
          ? '打开' + (text || '操作菜单')
          : text)
  if (el.hasAttribute('title')) el.removeAttribute('title')
  if (!el.getAttribute('aria-label') && !el.textContent?.trim() && tip) el.setAttribute('aria-label', tip)
  return tip.replace(/^选择选择/, '选择')
}

// One viewport layer also covers controls mounted by React Flow, Radix portals and notifications.
export function Tips() {
  useEffect(() => {
    const bubble = document.createElement('div')
    bubble.id = 'studio-tip'
    bubble.setAttribute('role', 'tooltip')
    let active: HTMLElement | null = null
    let timer = 0
    let frame = 0
    let touch = 0
    // Opening a side panel moves the React Flow viewport underneath a
    // stationary pointer. Keep a keyboard hint attached to its focused control.
    const viewportObserver = new MutationObserver(reposition)
    const focusedControl = () =>
      active && active === document.activeElement && active.closest('.react-flow__viewport, [role=dialog]')
    function clear() {
      viewportObserver.disconnect()
      clearTimeout(timer)
      cancelAnimationFrame(frame)
      if (active) {
        const previous = active
          .getAttribute('aria-describedby')
          ?.split(' ')
          .filter((item) => item !== bubble.id)
          .join(' ')
        if (previous) active.setAttribute('aria-describedby', previous)
        else active.removeAttribute('aria-describedby')
      }
      active = null
      bubble.remove()
    }
    function position(rect: DOMRect) {
      if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth) return clear()
      const { width, height } = bubble.getBoundingClientRect()
      const left = Math.max(6, Math.min(innerWidth - width - 6, rect.left + (rect.width - width) / 2))
      const top =
        rect.top >= height + 12 ? rect.top - height - 7 : Math.min(innerHeight - height - 6, rect.bottom + 7)
      bubble.style.left = left + 'px'
      bubble.style.top = Math.max(top, 6) + 'px'
    }
    function reposition() {
      if (!active || active !== document.activeElement) return clear()
      if (!bubble.isConnected) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (active && bubble.isConnected) position(active.getBoundingClientRect())
      })
    }
    function show(el: HTMLElement | null, immediate = false) {
      if (!el || Date.now() < touch) {
        clear()
        return
      }
      if (el === active && bubble.isConnected) return
      clear()
      const description = hint(el)
      if (!description) return
      active = el
      timer = window.setTimeout(
        () => {
          if (!el.isConnected || el !== active) return clear()
          const rect = el.getBoundingClientRect()
          if (!rect.width || !rect.height) return clear()
          bubble.textContent = hint(el) || description
          document.body.appendChild(bubble)
          el.setAttribute(
            'aria-describedby',
            [el.getAttribute('aria-describedby'), bubble.id].filter(Boolean).join(' '),
          )
          position(rect)
          const viewport = el.closest('.react-flow__viewport')
          if (viewport && el === active) viewportObserver.observe(viewport, { attributeFilter: ['style'] })
        },
        immediate ? 30 : 180,
      )
    }
    function over(e: PointerEvent) {
      if (e.pointerType === 'touch') return
      const target = control(e.target)
      if (focusedControl() && (!target || target === active)) return
      show(target)
    }
    function out(e: PointerEvent) {
      if (focusedControl()) return
      if (active && active.contains(e.target as Node) && !active.contains(e.relatedTarget as Node | null)) clear()
    }
    function down(e: PointerEvent) {
      if (e.pointerType === 'touch') touch = Date.now() + 1000
      clear()
    }
    // Unlike action tips, the explanation is itself the touch target.
    function click(e: MouseEvent) {
      const el = control(e.target)
      if (!el?.hasAttribute('data-context-help')) return
      touch = 0
      show(el, true)
    }
    function focus(e: FocusEvent) {
      show(control(e.target), true)
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') clear()
      if (e.key === 'Tab') touch = 0
    }
    const controller = new AbortController()
    const opts = { capture: true, signal: controller.signal }
    document.addEventListener('pointerover', over, opts)
    document.addEventListener('pointerout', out, opts)
    document.addEventListener('pointerdown', down, opts)
    document.addEventListener('click', click, opts)
    document.addEventListener('focusin', focus, opts)
    document.addEventListener('focusout', clear, opts)
    document.addEventListener('keydown', key, opts)
    window.addEventListener('resize', clear, opts)
    // A dialog can finish scrolling a focused button into view after the
    // tooltip is already painted. Follow focus instead of losing the hint.
    document.addEventListener('scroll', reposition, opts)
    const observer = new MutationObserver(() => {
      if (active && !active.isConnected) clear()
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => {
      controller.abort()
      observer.disconnect()
      clear()
    }
  }, [])
  return null
}
