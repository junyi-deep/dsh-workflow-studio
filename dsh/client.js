/* DeepSeek Harness browser client: the official ModuleLoader + Slots contract. */
window.__ModuleLoader__.load({
  id: 'dsh-workflow-studio',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState } = require('react')

    function WorkflowStudioLauncher() {
      const [open, setOpen] = useState(false)
      const closeRef = useRef(null)
      useEffect(() => {
        if (!open) return undefined
        const previous = document.activeElement
        closeRef.current?.focus()
        const onKey = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('keydown', onKey)
          if (previous instanceof HTMLElement) previous.focus()
        }
      }, [open])

      return h(
        'div',
        { style: { width: '100%' } },
        h(
          'button',
          {
            type: 'button',
            onClick: () => setOpen(true),
            'aria-haspopup': 'dialog',
            style: {
              width: '100%',
              padding: '9px 12px',
              border: '1px solid var(--border, #d9d9de)',
              borderRadius: 8,
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              textAlign: 'left',
            },
          },
          'Workflow Studio',
        ),
        open &&
          h(
            'div',
            {
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': 'DSH Workflow Studio',
              style: {
                position: 'fixed',
                inset: 0,
                zIndex: 1000,
                background: 'var(--background, #fff)',
                display: 'flex',
                flexDirection: 'column',
              },
            },
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  minHeight: 44,
                  padding: '0 12px',
                  borderBottom: '1px solid var(--border, #d9d9de)',
                },
              },
              h('strong', { style: { fontWeight: 600, fontSize: 14 } }, 'DSH Workflow Studio'),
              h(
                'button',
                {
                  ref: closeRef,
                  type: 'button',
                  onClick: () => setOpen(false),
                  'aria-label': '关闭 Workflow Studio',
                  style: {
                    padding: '5px 12px',
                    fontSize: 13,
                    fontWeight: 500,
                    background: 'transparent',
                    borderRadius: 6,
                    color: 'inherit',
                    border: '1px solid var(--border, #d9dfe2)',
                    cursor: 'pointer',
                  },
                },
                '关闭',
              ),
            ),
            h('iframe', {
              title: 'DSH Workflow Studio',
              src: '/workflow-studio/',
              style: { width: '100%', height: '100%', border: 0, flex: 1, minHeight: 0 },
            }),
          ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            {
              name: 'sidebar.footer.action',
              id: 'dsh-workflow-studio',
              order: 50,
            },
            WorkflowStudioLauncher,
          ),
        )
      },
    }
  },
})
