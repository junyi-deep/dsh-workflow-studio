/* DeepSeek Harness browser client: a global panel in both Web and Tauri. */
window.__ModuleLoader__.load({
  id: 'dsh-workflow-studio',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState, useId } = require('react')
    const { createPortal } = require('react-dom')
    const id = 'dsh-workflow-studio'
    const label = 'Workflow Studio'

    function StudioIcon({ size = 16 }) {
      const icon = useRef(null)
      const [anchor, setAnchor] = useState(null)
      const tipId = useId()
      // DSH owns the button. The collapsed rail already has a native DSH bubble.
      useEffect(() => {
        const button = icon.current?.closest('button')
        if (!button || !button.textContent.trim()) return
        const show = (event) => {
          if (event.pointerType === 'touch' || (event.type === 'focus' && !button.matches(':focus-visible')))
            return
          setAnchor(button.getBoundingClientRect())
        }
        const hide = () => setAnchor(null)
        const onKey = (event) => {
          if (event.key === 'Escape') hide()
        }
        const events = {
          pointerenter: show,
          pointerleave: hide,
          focus: show,
          blur: hide,
          click: hide,
          keydown: onKey,
        }
        for (const [name, handler] of Object.entries(events)) button.addEventListener(name, handler)
        return () => {
          for (const [name, handler] of Object.entries(events)) button.removeEventListener(name, handler)
        }
      }, [])
      useEffect(() => {
        if (!anchor) return
        const button = icon.current.closest('button')
        const previous = button.getAttribute('aria-describedby')
        button.setAttribute('aria-describedby', [previous, tipId].filter(Boolean).join(' '))
        const hide = () => setAnchor(null)
        window.addEventListener('scroll', hide, true)
        window.addEventListener('resize', hide)
        return () => {
          if (previous === null) button.removeAttribute('aria-describedby')
          else button.setAttribute('aria-describedby', previous)
          window.removeEventListener('scroll', hide, true)
          window.removeEventListener('resize', hide)
        }
      }, [anchor, tipId])

      return h(
        'span',
        { style: { display: 'inline-flex' } },
        h(
          'svg',
          {
            ref: icon,
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': true,
          },
          h('rect', { x: 3, y: 3, width: 7, height: 7, rx: 2 }),
          h('rect', { x: 14, y: 14, width: 7, height: 7, rx: 2 }),
          h('path', { d: 'M10 6.5h4a3.5 3.5 0 0 1 3.5 3.5v4M14 17.5h-4A3.5 3.5 0 0 1 6.5 14v-4' }),
        ),
        anchor &&
          createPortal(
            h(
              'div',
              {
                role: 'tooltip',
                id: tipId,
                style: {
                  position: 'fixed',
                  pointerEvents: 'none',
                  zIndex: 2147483646,
                  left: Math.max(8, Math.min(anchor.left + 10, window.innerWidth - 194)),
                  top:
                    anchor.bottom + 46 < window.innerHeight ? anchor.bottom + 6 : Math.max(8, anchor.top - 38),
                  padding: '6px 10px',
                  maxWidth: 'calc(100vw - 16px)',
                  borderRadius: 6,
                  background: '#1b2527',
                  color: 'white',
                  fontSize: 12,
                  lineHeight: '18px',
                },
              },
              '设计、运行和排查工作流',
            ),
            document.body,
          ),
      )
    }

    function StudioPanel({ usePanelInfo, close }) {
      const active = usePanelInfo((state) => state.activePanelId === id)
      const [expanded, setExpanded] = useState(false)
      if (!active) return null
      // The expanded panel covers the shell's macOS traffic-light gutter.
      const inset =
        expanded &&
        (document.documentElement.dataset.platform === 'darwin' || navigator.platform.startsWith('Mac'))
          ? 88
          : 12
      const action = {
        flexShrink: 0,
        borderRadius: 6,
        fontSize: 13,
        padding: '5px 10px',
        cursor: 'pointer',
        color: 'inherit',
        background: 'transparent',
        border: '1px solid var(--border, #d9dfe2)',
      }
      return h(
        'section',
        {
          'aria-label': 'DSH Workflow Studio',
          style: {
            display: 'flex',
            flexDirection: 'column',
            minWidth: 0,
            minHeight: 0,
            height: '100%',
            background: 'var(--background, #fff)',
            ...(expanded
              ? {
                  position: 'fixed',
                  inset: 0,
                  paddingTop: 'var(--dsh-frame-chrome-top, 0px)',
                  boxSizing: 'border-box',
                  zIndex: 1000,
                }
              : {}),
          },
        },
        h(
          'div',
          {
            'data-window-drag': '',
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              minHeight: 'max(44px, var(--dsh-frame-top-clearance, 0px))',
              paddingInlineStart: `max(${inset}px, var(--dsh-frame-leading-clearance, 0px))`,
              paddingInlineEnd: 12,
              gap: 8,
              borderBottom: '1px solid var(--border, #d9dfe2)',
            },
          },
          h(
            'strong',
            {
              style: {
                marginRight: 'auto',
                fontWeight: 600,
                fontSize: 14,
                overflow: 'hidden',
                whiteSpace: 'nowrap',
                textOverflow: 'ellipsis',
              },
            },
            label,
          ),
          h(
            'button',
            { type: 'button', style: action, 'aria-pressed': expanded, onClick: () => setExpanded(!expanded) },
            expanded ? '还原' : '展开工作台',
          ),
          h(
            'button',
            { type: 'button', style: action, 'aria-label': '关闭 Workflow Studio', onClick: close },
            '关闭',
          ),
        ),
        h('iframe', {
          title: 'DSH Workflow Studio',
          src: '/workflow-studio/',
          style: { width: '100%', height: '100%', border: 0, flex: 1, minHeight: 0 },
        }),
      )
    }

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            { name: 'main', key: id, inject: () => ({ close: () => ctx.layout.selectPanel(null) }) },
            StudioPanel,
          ),
        )
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id, order: 14, label: () => label }, StudioIcon),
        )
      },
    }
  },
})
