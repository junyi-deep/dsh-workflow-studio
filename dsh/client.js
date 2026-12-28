/* DeepSeek Harness 0.3.x client, shared by Web and Tauri. */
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
        const button = target.current.closest('button')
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
        children,
        tip,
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
        h('iframe', { title: 'DSH Workflow Studio', src: '/workflow-studio/', style: frameStyle }),
      )
    }

    // Resolve the retained Session at the time of the action. Never expose its id,
    // messages or composer contents to the iframe. The user submits via DSH.
    function fillDraft(sessions, sessionId, allowed, text) {
      if (!allowed) return '当前会话没有输入权限。'
      if (typeof text !== 'string' || !text.trim()) return '草稿内容为空。'
      if (text.length > 64_000) return '草稿过长，请精简至 64,000 个字符以内。'
      const scope = sessions.scope(sessionId)
      const binding = sessions.binding(sessionId)
      const resolver = scope?.get('conversation', false)?.input
      const input = resolver?.for(scope)
      if (!binding || !input) return '当前 DSH 会话不可用，请重新打开工作流标签。'
      const state = input.state.getSnapshot()
      if (state.phase !== 'plain' || !input.canInsertReferences()) return '当前会话暂时无法输入，请稍后重试。'
      const occupied = 'DSH 输入框已有内容，请先处理原草稿。'
      if (state.draft || state.attachmentIds.length || state.occurrences.length) return occupied
      const status = resolver.requestDraftInitialization(binding, { prompt: text, whenDraftExists: 'keep' })
      if (status === 'preserved') return occupied
      if (status !== 'applied') return 'DSH 输入框忙，请稍后重试。'
      input.focus()
    }

    // The conversation slot unmounts when the user returns to Chat. Keep only
    // correlation metadata here, never prompts, replies or workflow contents.
    const requests = new Map()
    function pending(sessionId) {
      const request = requests.get(sessionId)
      if (request && Date.now() < request.until) return request
      requests.delete(sessionId)
    }
    function routeOf(source) {
      const { pathname, search } = source.location
      if (!/^\/workflow-studio\/(copilot|designer\/[\w-]+)$/.test(pathname)) return
      const key = pathname.endsWith('/copilot') ? 'workflowId' : 'draft'
      const value = new URLSearchParams(search).get(key)
      return pathname + '?dshSession=1&dshResume=1' + (value ? '&' + key + '=' + encodeURIComponent(value) : '')
    }
    const marker = (id) => '[DSH Workflow Studio #' + id + ']'
    const fail = (error) => ({ phase: 'error', error })

    // Only inspect durable messages. A step can finish before the agent is
    // done using tools, and a cancelled turn can contain a valid JSON prefix.
    function readTurn(entries, request) {
      let start = entries.length
      while (start > 0) {
        const entry = entries[--start]
        if (entry.type !== 'event') continue
        if (request && entry.event.seq <= request.since) {
          start++
          break
        }
        if (!request && entry.event.type === 'turn/start') break
      }
      let turn,
        assistant,
        matched = false,
        writers = 0
      for (let i = start; i < entries.length; i++) {
        const entry = entries[i]
        if (entry.type !== 'event') continue
        const { type, data } = entry.event
        if (type === 'turn/start') {
          if (matched) return fail('原会话轮次没有正常结束，请重新发送需求。')
          turn = data.turn
          assistant = undefined
          writers = 0
        } else if (turn !== undefined && type === 'user/message' && data.source?.kind === 'user') {
          writers++
          if (!request || data.content.some((b) => b.type === 'text' && b.text.includes(marker(request.id))))
            matched = true
        } else if (matched && data?.turn === turn && type === 'assistant/message') {
          assistant = data
        } else if (type === 'turn/end' && data.turn === turn) {
          if (matched) {
            if (writers !== 1) return fail('该轮包含多条用户消息，请单独发送工作流需求。')
            if (data.reason?.kind !== 'completed' || assistant?.interrupted)
              return fail('本轮回复已中止或未完整生成，请重试。')
            const blocks = assistant?.message?.content ?? []
            // ACP can interleave activity and text in one settled message.
            const lastTool = blocks.findLastIndex((block) => block.type === 'tool-call')
            let text = ''
            for (const block of blocks.slice(lastTool + 1)) {
              if (block.type !== 'text') continue
              if (text.length + block.text.length > 500000) return fail('提案过长，请让助手精简回复。')
              text += block.text
            }
            return text.trim() ? { phase: 'reply', text } : fail('该回复没有可审阅的文本。')
          }
          turn = undefined
        }
      }
      if (!request) return fail('当前会话还没有完整回复，请等待本轮结束后重试。')
      return { phase: matched ? 'generating' : 'waiting' }
    }

    function SessionStudio({ sessions, sessionId, allowed, readable }) {
      const frame = useRef(null)
      const [src] = useState(() => pending(sessionId)?.route ?? '/workflow-studio/?dshSession=1')
      useEffect(() => {
        const origin = window.location.origin
        let stop = () => {}
        let watcher
        const receive = (event) => {
          const source = frame.current?.contentWindow
          if (!source || event.origin !== origin || event.source !== source) return
          const data = event.data
          if (typeof data?.id !== 'string' || !data.id.trim() || data.id.length > 128) return
          if (data.type === id + ':unwatch') {
            if (watcher === data.id) stop()
            return
          }
          if (data.type === id + ':finish') {
            if (data.id === pending(sessionId)?.id) {
              stop()
              requests.delete(sessionId)
            }
            return
          }
          const watch = data.type === id + ':watch'
          const latest = data.type === id + ':latest'
          if (!watch && !latest && data.type !== id + ':draft') return
          const reply = (result) =>
            source.postMessage({ type: id + ':proposal', watcher: data.id, ...result }, origin)
          const unavailable = '当前 DSH 会话未开放回复读取权限或事件接口。'
          let error
          try {
            const route = routeOf(source)
            const feed = readable && sessions.binding(sessionId)?.eventSource
            if (watch || latest) {
              const request = watch ? pending(sessionId) : undefined
              if (!route || (watch && request?.route !== route)) return
              if (!feed) return reply(fail(unavailable))
              if (latest) return reply(readTurn(feed.getSnapshot().entries))
              stop()
              watcher = data.id
              let phase
              const check = () => {
                if (requests.get(sessionId) !== request || routeOf(source) !== route) return stop()
                const result = readTurn(feed.getSnapshot().entries, request)
                if (phase === result.phase) return
                phase = result.phase
                reply({ id: request.id, base: request.base, ...result })
                if (phase === 'reply' || phase === 'error') stop()
              }
              const unsubscribe = feed.subscribe(() => {
                // A long stream may have thousands of transient updates.
                const change = feed.getSnapshot().change
                if (
                  change?.kind === 'append' &&
                  !change.entries.some(
                    (e) => e.type === 'event' && ['turn/end', 'user/message', 'turn/start'].includes(e.event.type),
                  )
                )
                  return
                check()
              })
              const timer = setTimeout(
                () => {
                  reply({ id: request.id, ...fail('等待回复已超时，可以手动读取最近一轮回复。') })
                  stop()
                },
                Math.max(0, request.until - Date.now()),
              )
              stop = () => {
                unsubscribe()
                clearTimeout(timer)
                stop = () => {}
              }
              check()
              return
            }
            const track = typeof data.base === 'string'
            if (
              track &&
              (!feed || !route || !/^[a-f0-9]{64}$/.test(data.base) || !/^[a-f0-9-]{36}$/.test(data.id))
            )
              error = unavailable
            else {
              const since =
                track && (feed.getSnapshot().entries.findLast((e) => e.type === 'event')?.event.seq ?? -1)
              const text =
                track && typeof data.text === 'string' && data.text.trim()
                  ? data.text + '\n' + marker(data.id) + '（请求标记，无需复述）'
                  : data.text
              error = fillDraft(sessions, sessionId, allowed, text)
              if (!error && track) {
                stop()
                const until = Date.now() + 30 * 60 * 1000
                requests.delete(sessionId)
                if (requests.size >= 64) requests.delete(requests.keys().next().value)
                requests.set(sessionId, { id: data.id, base: data.base, since, route, until })
              }
            }
          } catch {
            if (watch || latest) return reply(fail(unavailable))
            error = '无法写入 DSH 草稿，请检查当前会话是否可用。'
          }
          source.postMessage(
            { type: id + ':draft-result', id: data.id, ok: !error, ...(error ? { error } : {}) },
            origin,
          )
        }
        window.addEventListener('message', receive)
        return () => {
          stop()
          window.removeEventListener('message', receive)
        }
      }, [sessions, sessionId, allowed, readable])
      return h(
        'section',
        {
          'aria-label': '工作流',
          // DSH's transparent chat-width handles span the whole view at z-index 0.
          // Use the content layer, below the native composer (z-index 9).
          style: { ...panelStyle, position: 'relative', zIndex: 1, flex: 1 },
        },
        h('iframe', {
          ref: frame,
          title: 'DSH 会话工作流',
          name: id + ':session',
          src,
          style: frameStyle,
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
        ctx.inject(['sessions'], (scope) =>
          scope.slots.inject('conversation.view', () =>
            scope.slots.register(
              { name: 'conversation.view', id, order: 28, label: () => '工作流' },
              function WorkflowView({ sessionId, useAccess }) {
                const allowed = useAccess('session/prompt') === true
                const events = useAccess('session/events')
                const observe = useAccess('session/observeEvent')
                const readable = events === true && observe === true
                return h(SessionStudio, { key: sessionId, sessions: scope.sessions, sessionId, allowed, readable })
              },
            ),
          ),
        )
      },
    }
  },
})
