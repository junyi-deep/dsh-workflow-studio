/* DeepSeek Harness 0.3.x and 0.4.x client, shared by Web and Tauri. */
window.__ModuleLoader__.load({
  id: 'dsh-workflow-studio',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState, useId } = require('react')
    const { createPortal } = require('react-dom')
    const id = 'dsh-workflow-studio'
    const label = 'Workflow Studio'
    const frameStyle = { display: 'block', width: '100%', height: '100%', border: 0, flex: 1, minHeight: 0 }
    const panelStyle = {
      display: 'flex',
      flexDirection: 'column',
      minWidth: 0,
      minHeight: 0,
      height: '100%',
      background: 'var(--dsw-alias-bg-base, Canvas)',
      color: 'var(--dsw-alias-label-primary, CanvasText)',
    }
    const border = '1px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 14%, transparent))'

    // The sidebar owns the button, so listen on the whole row (including its label).
    // A portal keeps both the rail and the toolbar tooltips outside clipping ancestors.
    function useButtonTip(target, text, sidebar = false) {
      const [anchor, setAnchor] = useState(null)
      const tipId = useId()
      useEffect(() => {
        const button = target.current?.closest('button')
        if (!button) return
        const show = (event) => {
          // The collapsed rail already has a DSH tooltip.
          if (sidebar && !button.textContent.trim()) return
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
      }, [target, sidebar])
      useEffect(() => {
        if (!anchor) return
        const button = target.current?.closest('button')
        if (!button) return
        // DSH owns the trailing description of a panel row and can update it
        // while a tooltip is open. Remove only our token on dismissal.
        const descriptions = () => (button.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean)
        button.setAttribute('aria-describedby', [...descriptions(), tipId].join(' '))
        const hide = () => setAnchor(null)
        window.addEventListener('scroll', hide, true)
        window.addEventListener('resize', hide)
        return () => {
          const remaining = descriptions().filter((id) => id !== tipId)
          if (remaining.length) button.setAttribute('aria-describedby', remaining.join(' '))
          else button.removeAttribute('aria-describedby')
          window.removeEventListener('scroll', hide, true)
          window.removeEventListener('resize', hide)
        }
      }, [anchor, tipId, target])

      if (!anchor) return null
      return createPortal(
        h(
          'div',
          {
            role: 'tooltip',
            id: tipId,
            style: {
              position: 'fixed',
              pointerEvents: 'none',
              zIndex: 2147483646,
              ...(sidebar
                ? { left: Math.max(8, Math.min(anchor.left + 10, window.innerWidth - 210)) }
                : { right: Math.max(8, Math.min(window.innerWidth - anchor.right, window.innerWidth - 216)) }),
              ...(anchor.bottom + 54 < window.innerHeight
                ? { top: anchor.bottom + 6 }
                : { bottom: window.innerHeight - anchor.top + 6 }),
              padding: '3px 7px',
              boxSizing: 'border-box',
              maxWidth: 'min(208px, calc(100vw - 16px))',
              borderRadius: 'var(--dsw-radius-sm, 6px)',
              background: 'var(--dsw-alias-tooltip-bg, CanvasText)',
              color: 'var(--dsw-alias-tooltip-label, Canvas)',
              fontSize: 13,
              lineHeight: '20px',
            },
          },
          text,
        ),
        document.body,
      )
    }

    function StudioIcon({ size = 16 }) {
      const icon = useRef(null)
      const tip = useButtonTip(icon, '设计、运行和排查工作流', true)
      return h(
        'span',
        { style: { display: 'inline-flex' } },
        h(
          'svg',
          {
            ref: icon,
            width: size,
            height: size,
            viewBox: '8 6 48 50',
            fill: 'currentColor',
            'aria-hidden': true,
          },
          // A slimmer arch keeps the passage open at DSH's 16px sidebar size.
          h('path', { d: 'M12 50V28a20 20 0 0 1 40 0v22l-6-4V28a14 14 0 0 0-28 0v18z' }),
          h('path', { d: 'M22 53l8-25h4l8 25-10-5z' }),
        ),
        tip,
      )
    }

    function ToolbarAction({ name, description, icon, children, ...props }) {
      const ref = useRef(null)
      const tip = useButtonTip(ref, description)
      return h(
        'button',
        { ref, type: 'button', 'aria-label': name, ...props },
        h(
          'svg',
          {
            width: 16,
            height: 16,
            viewBox: '0 0 24 24',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            fill: 'none',
            'aria-hidden': true,
          },
          h('path', { d: icon }),
        ),
        h('span', null, children),
        tip,
      )
    }

    function ChatViews({ renderSlot }) {
      return renderSlot('conversation.session', { view: 'chat' })
    }

    function EmbeddedConversation({ renderFactorySlot, openWorkspace }) {
      return renderFactorySlot(
        'conversation.content',
        {
          variant: 'embedded',
          phase: 'active',
          hero: false,
          onWorkspaceSelected: openWorkspace,
        },
        { slots: { views: ChatViews } },
      )
    }

    // Only forward new, explicitly marked proposals for the active request.
    // Conversation history and ordinary assistant messages stay in DSH.
    function watchProposals(source, detail) {
      if (!source?.subscribe || !source.getSnapshot) return
      let last = -1
      function read(initial) {
        for (const entry of source.getSnapshot().entries) {
          if (entry.type !== 'event') continue
          const event = entry.event
          if (event.seq <= last) continue
          last = event.seq
          if (initial || event.type !== 'assistant/message' || event.data.interrupted) continue
          const requestId = detail.requestId()
          if (!requestId) continue
          const content = event.data.message?.content
          if (!Array.isArray(content)) continue
          const text = content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
          for (const match of text.matchAll(/^```(?:workflow-studio|json)\s*\n([\s\S]*?)^```/gim)) {
            try {
              const { requestId: id, actions, summary } = JSON.parse(match[1])
              if (id === requestId && Array.isArray(actions)) detail.propose(id, { actions, summary })
            } catch {
              // A malformed code sample is not an edit.
            }
          }
        }
      }
      read(true)
      return source.subscribe(() => read(false))
    }

    // Only track tool names for this turn. Chat text stays in DSH.
    function watchRecording(source, { noAction, begin, finish }) {
      if (!source?.subscribe || !source.getSnapshot || !noAction) return
      let last = -1
      let waiting = false
      let used = false
      function read(initial) {
        for (const entry of source.getSnapshot().entries) {
          if (entry.type !== 'event' || entry.event.seq <= last) continue
          const event = entry.event
          last = event.seq
          if (initial) continue
          if (event.type === 'user/message') {
            waiting = true
            used = false
            begin?.()
          }
          if (!waiting || event.type !== 'assistant/message' || event.data.interrupted) continue
          const content = event.data.message?.content
          if (!Array.isArray(content)) continue
          const calls = content.filter((part) => part.type === 'tool-call')
          if (calls.some((call) => call.name === 'recording_browser')) used = true
          else if (!calls.length) {
            waiting = false
            if (used) finish?.()
            else noAction()
          }
        }
      }
      read(true)
      return source.subscribe(() => read(false))
    }

    function StudioPanel({ usePanelInfo, close, connectChat, SessionProvider, renderSlot }) {
      const active = usePanelInfo((state) => state.activePanelId === id)
      const [expanded, setExpanded] = useState(false)
      const frame = useRef(null)
      const [chat, setChat] = useState(null)
      useEffect(() => {
        const element = frame.current
        if (!active || !element) return
        let release
        function attach(event) {
          const { mount, signal, ready, fail } = event.detail
          if (signal.aborted || !mount.isConnected || mount.ownerDocument !== document) return
          event.preventDefault()
          release?.()
          const designer = event.type === 'workflow-designer-chat'
          const owner = element.contentWindow
          let reference
          let unsubscribe
          let disposed = false
          const dispose = () => {
            if (disposed) return
            disposed = true
            if (release === dispose) release = undefined
            signal.removeEventListener('abort', dispose)
            owner?.removeEventListener('pagehide', dispose)
            unsubscribe?.()
            setChat(null)
            if (designer) mount.remove()
            reference?.release()
          }
          release = dispose
          signal.addEventListener('abort', dispose, { once: true })
          // A full iframe navigation skips the editor's React cleanup. Its
          // portal lives in the host document and would cover the next page.
          owner?.addEventListener('pagehide', dispose, { once: true })
          if (!SessionProvider || !renderSlot) {
            fail()
            return
          }
          if (designer && !event.detail.sessionId) return fail()
          // A newly created session can take a moment to reach the host client.
          // Retry only an existing binding, never session creation or a message.
          async function mountSession(retry) {
            try {
              const handle = await connectChat(signal, designer ? event.detail.sessionId : undefined)
              if (!handle) {
                if (!disposed) fail()
                return
              }
              if (disposed) {
                handle.reference.release()
                return
              }
              reference = handle.reference
              await reference.ready
              if (disposed) return
              if (designer) unsubscribe = watchProposals(reference.binding.eventSource, event.detail)
              else unsubscribe = watchRecording(reference.binding.eventSource, event.detail)
              setChat({ mount, reference })
              ready(handle.quote, handle.sessionId)
            } catch {
              if (disposed) return
              if (retry && !unsubscribe) {
                reference?.release()
                reference = undefined
                await new Promise((resolve) => setTimeout(resolve, 350))
                if (!disposed) await mountSession(false)
                return
              }
              dispose()
              fail()
            }
          }
          void mountSession(designer)
        }
        element.addEventListener('workflow-recording-chat', attach)
        element.addEventListener('workflow-designer-chat', attach)
        return () => {
          element.removeEventListener('workflow-recording-chat', attach)
          element.removeEventListener('workflow-designer-chat', attach)
          release?.()
        }
      }, [active, connectChat])
      if (!active) return null
      // The expanded panel covers the shell's macOS traffic-light gutter.
      const inset =
        expanded &&
        (document.documentElement.dataset.platform === 'darwin' || navigator.platform.startsWith('Mac'))
          ? 88
          : 12
      return h(
        'section',
        {
          'aria-label': 'DSH Workflow Studio',
          className: expanded ? 'dsh-workflow-studio-expanded' : undefined,
          style: expanded ? { ...panelStyle, height: 'auto' } : panelStyle,
        },
        h(
          'div',
          {
            'data-window-drag': '',
            className: 'dsh-workflow-studio-tools',
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              minHeight: 'max(44px, var(--dsh-frame-top-clearance, 0px))',
              paddingInlineStart: `max(${inset}px, var(--dsh-frame-leading-clearance, 0px))`,
              paddingInlineEnd: 12,
              gap: 4,
              borderBottom: border,
            },
          },
          h(
            'style',
            null,
            `
            .dsh-workflow-studio-expanded {
              position: fixed; inset: var(--dsh-frame-chrome-top, 0px) 0 0; z-index: 1000;
            }
            /* Tauri sets chrome-top to zero even with a visible Windows caption.
               Keep the entire panel below it so native controls retain their hit targets. */
            html[data-windows-titlebar]:not([data-fullscreen]) .dsh-workflow-studio-expanded {
              top: max(var(--dsh-windows-titlebar-height, 0px), var(--dsh-frame-chrome-top, 0px));
            }
            .dsh-workflow-studio-tools > button {
              -webkit-app-region: no-drag;
              display: inline-flex; flex-shrink: 0; align-items: center; gap: 6px; min-height: 32px;
              border: 0; border-radius: var(--dsw-radius-sm, 6px); padding: 4px 9px; cursor: pointer;
              font: inherit; font-size: 13px; color: var(--dsw-alias-label-secondary, inherit); background: transparent;
            }
            /* Narrow drawers reserve room for the host's window and sidebar controls. */
            @media (max-width: 460px) {
              .dsh-workflow-studio-tools > button { min-width: 36px; min-height: 36px; justify-content: center }
              .dsh-workflow-studio-tools > button > span { display: none }
            }
            .dsh-workflow-studio-tools > button:is(:hover, :focus-visible) {
              color: var(--dsw-alias-label-primary, inherit);
              background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent));
            }
            .dsh-workflow-studio-tools > button:focus-visible {
              outline: 2px solid var(--dsw-alias-state-business-primary, Highlight); outline-offset: 1px;
            }
          `,
          ),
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
            ToolbarAction,
            {
              name: expanded ? '还原' : '展开工作台',
              description: expanded ? '恢复 DSH 侧栏和面板' : '隐藏 DSH 侧栏，扩大工作区',
              icon: expanded ? 'M9 3v6H3m18 0h-6V3M3 15h6v6m6 0v-6h6' : 'M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6',
              'aria-pressed': expanded,
              onClick: () => setExpanded(!expanded),
            },
            expanded ? '还原' : '展开工作台',
          ),
          h(
            ToolbarAction,
            {
              name: '关闭 Workflow Studio',
              description: '关闭工作台，返回 DSH',
              icon: 'M6 6l12 12M6 18 18 6',
              onClick: close,
            },
            '关闭',
          ),
        ),
        h('iframe', { ref: frame, title: 'DSH Workflow Studio', src: '/workflow-studio/', style: frameStyle }),
        chat &&
          createPortal(
            h(
              SessionProvider,
              { session: chat.reference, empty: () => h('p', null, '正在打开 DSH 会话…') },
              renderSlot('workflow-studio.conversation', {}),
            ),
            chat.mount,
          ),
      )
    }

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        async function connectChat(signal, boundSessionId) {
          const sessions = ctx.get?.('sessions', false) ?? ctx.sessions
          const conversation = ctx.get?.('conversation', false) ?? ctx.conversation
          if (!sessions?.create || !sessions.retain || !conversation?.input)
            throw new Error('DSH session unavailable')
          const sessionId = boundSessionId ?? (await sessions.create())
          if (signal.aborted) return
          const reference = sessions.retain(sessionId, {
            source: 'workflowStudio',
            facets: { conversation: true },
            signal,
          })
          return {
            reference,
            sessionId,
            quote: (text, summary) => conversation.input.for(reference.binding.ctx).insertQuote(text, summary),
          }
        }
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: id,
              inject: () => ({ close: () => ctx.layout.selectPanel(null), connectChat }),
              children: {
                'workflow-studio.conversation': {
                  kind: 'single',
                  scope: 'session',
                  inject: {
                    openWorkspace: (workspaceId, adopt) => ctx.uiWorkspace.openWorkspace(workspaceId, adopt),
                  },
                },
              },
            },
            StudioPanel,
          ),
        )
        ctx.slots.inject('workflow-studio.conversation', () =>
          ctx.slots.register({ name: 'workflow-studio.conversation' }, EmbeddedConversation),
        )
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id, order: 14, label: () => label }, StudioIcon),
        )
      },
    }
  },
})
