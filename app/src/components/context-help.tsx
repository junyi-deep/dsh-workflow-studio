import { Bot, CircleHelp } from 'lucide-react'
import './context-help.css'

/** A short, dismissible explanation. Warnings and errors stay in the form. */
export function HelpTip({ text, label = '查看说明' }: { text: string; label?: string }) {
  return (
    <button
      type="button"
      className="context-help nodrag nopan"
      aria-label={label}
      data-tip={text}
      data-context-help=""
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      <CircleHelp aria-hidden />
    </button>
  )
}

// Small inline marks keep client pickers usable offline, including hosted WebViews.
export function AgentIcon({ agent, size = 16 }: { agent?: string; size?: number }) {
  const id = agent?.trim().toLowerCase() ?? ''
  const props = {
    width: size,
    height: size,
    className: 'studio-agent-icon',
    'aria-hidden': true,
    viewBox: '0 0 24 24',
  } as const
  if (/claude|anthropic/.test(id))
    return (
      <svg {...props} data-agent="claude" fill="#D87754">
        <g transform="translate(12 12)">
          {Array.from({ length: 12 }, (_, i) => (
            <path
              key={i}
              transform={'rotate(' + (30 * i - 9) + ')'}
              d={i % 3 === 0 ? 'M-1.6 1 -1 -10.4 .9 -11.8 1.3 -1Z' : 'M-1.4 1 -.7 -11.1 1 -10.6 1.6 0Z'}
            />
          ))}
          <circle r="3.5" />
        </g>
      </svg>
    )
  if (/codex|openai|gpt-/.test(id))
    return (
      <svg {...props} data-agent="codex" fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path fill="#2977E1" d="M6.4 20a6 6 0 0 1-1.8-11.7A7.8 7.8 0 0 1 19.8 10a5.3 5.3 0 0 1-1.7 10Z" />
        <path d="m7.4 9.7 3.2 3-3.2 3m5.3 0h3.9" stroke="white" strokeWidth="1.9" />
      </svg>
    )
  if (/dsh|deepseek|深度求索/.test(id))
    return (
      <svg {...props} data-agent="dsh" fill="#4D6BFE">
        <path
          d="M1.2 10.8C4 5.3 9 5.7 12.5 10c2.8 3.4 4.8 3.4 6.3 1.1a5.4 5.4 0 0 1-2.7-5.2c2.2.4 3.4 1.1 4.3 2.5.5-1.4 1.2-2.3 3.3-3.2 0 3.8-.8 5.2-3 6.8C20 19.4 13 21.7 7 18.8c-3.1-1.5-4.9-4.4-5.8-8Zm2.3-.7c1.6 4.1 4.6 6.9 9.1 6.9-1.6-1-2.4-2.3-3.8-4-2.1-2.5-3.2-3.1-5.3-2.9Z"
          fillRule="evenodd"
        />
        <circle cx="7.3" cy="9.7" r=".9" fill="white" />
      </svg>
    )
  if (id.includes('opencode'))
    return (
      <svg {...props} data-agent="opencode" fill="currentColor">
        <path d="M3 2h18v20H3zm4 4v12h10V6z" fillRule="evenodd" />
        <path d="M7 11h10v7H7z" opacity=".35" />
      </svg>
    )
  return <Bot size={size} className="studio-agent-icon" aria-hidden />
}
