import { Component, Suspense, useEffect, useState, type ReactNode } from 'react'
import { Link, Outlet, useLocation } from 'react-router'
import {
  Activity,
  CalendarClock,
  ChartNoAxesCombined,
  FolderKanban,
  GitBranch,
  History,
  KeyRound,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Settings2,
  Sparkles,
  SquareMousePointer,
  Sun,
  Moon,
  PlugZap,
} from 'lucide-react'
import { toast } from 'sonner'
import { api, authToken, eventsSocket, setToken } from '@/lib/api'
import { useApiData } from '@/hooks/use-api'
import { useStudioStore } from '@/lib/studio-store'
import type { Capabilities } from '@/lib/types'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog'
import { PageLoading, ErrorState } from './page-state'
import './studio.css'

const navigation = [
  { to: '/', label: '概览', icon: ChartNoAxesCombined, group: '工作区' },
  { to: '/workflows', label: '工作流', icon: FolderKanban },
  { to: '/designer/new', label: '设计器', icon: GitBranch },
  { to: '/copilot', label: 'AI Copilot', icon: Sparkles },
  { to: '/recorder', label: '浏览器录制', icon: SquareMousePointer },
  { to: '/executions', label: '执行中心', icon: Activity, group: '运行管理' },
  { to: '/schedules', label: '计划', icon: CalendarClock },
  { to: '/versions', label: '版本', icon: History },
  { to: '/credentials', label: '凭据', icon: KeyRound },
  { to: '/settings', label: '设置', icon: Settings2 },
]
function Brand() {
  return (
    <div className="studio-brand">
      <svg width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <rect width="32" height="32" rx="9" fill="#08775F" />
        <path d="M9 10h7a6 6 0 0 1 6 6v6M9 10v12h13" stroke="white" strokeWidth="2" strokeLinecap="round" />
        <circle cx="9" cy="10" r="3" fill="white" />
        <circle cx="22" cy="22" r="3.25" fill="#a7f3ce" />
        <path d="M14 16h2" stroke="white" strokeWidth="2" strokeLinecap="round" />
      </svg>
      <span>
        Workflow Studio<small>DeepSeek Harness</small>
      </span>
    </div>
  )
}

class PageBoundary extends Component<{ children: ReactNode }, { error: string }> {
  state = { error: '' }
  static getDerivedStateFromError(error: Error) {
    return { error: error.message || '页面载入失败' }
  }
  render() {
    return this.state.error ? (
      <div className="studio-page">
        <ErrorState message={this.state.error} retry={() => location.reload()} />
      </div>
    ) : (
      this.props.children
    )
  }
}

function AuthPrompt() {
  const [open, setOpen] = useState(false)
  const [token, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const show = () => setOpen(true)
    window.addEventListener('studio:unauthorized', show)
    return () => window.removeEventListener('studio:unauthorized', show)
  }, [])
  const close = () => {
    setInput('')
    setError('')
    setOpen(false)
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) close()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>连接工作流服务</DialogTitle>
          <DialogDescription>此服务需要访问令牌。令牌只保存在当前标签页，关闭后清除。</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault()
            if (!token.trim()) return
            setBusy(true)
            try {
              await api('/capabilities', { headers: { Authorization: 'Bearer ' + token.trim() } })
              setToken(token)
              close()
              toast.success('服务已连接')
            } catch {
              setError('连接失败，请检查令牌和服务地址')
            } finally {
              setBusy(false)
            }
          }}
        >
          <Input
            aria-label="访问令牌"
            type="password"
            autoComplete="off"
            placeholder="访问令牌"
            maxLength={4096}
            value={token}
            onChange={(e) => setInput(e.target.value)}
          />
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          <Button disabled={busy || !token.trim()}>连接</Button>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function AppShell() {
  const { pathname } = useLocation()
  const { theme, setTheme } = useStudioStore()
  const [mobile, setMobile] = useState(() => innerWidth < 760)
  const [compact, setCompact] = useState(
    () => innerWidth < 1160 || localStorage.getItem('studio:rail') === 'compact',
  )
  const [drawer, setDrawer] = useState(false)
  const [dark, setDark] = useState(false)
  const [online, setOnline] = useState(false)
  const [token, setAuth] = useState(authToken)
  const { data: caps, error, refresh } = useApiData<Capabilities>(() => api('/capabilities'))
  const ready = !!caps && !error
  const current = navigation.find((item) =>
    item.to === '/' ? pathname === '/' : pathname.startsWith('/' + item.to.split('/')[1]),
  )
  useEffect(() => {
    const sizes = () => {
      setMobile(innerWidth < 760)
      setCompact(innerWidth < 1160 || localStorage.getItem('studio:rail') === 'compact')
      setDrawer(false)
    }
    const changed = () => setAuth(authToken())
    window.addEventListener('studio:token', changed)
    window.addEventListener('resize', sizes)
    const pulse = setInterval(() => void refresh(true), 30000)
    return () => {
      clearInterval(pulse)
      window.removeEventListener('resize', sizes)
      window.removeEventListener('studio:token', changed)
    }
  }, [refresh])
  useEffect(() => {
    const mode = matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      const isDark = theme === 'dark' || (theme === 'system' && mode.matches)
      document.documentElement.dataset.theme = isDark ? 'dark' : 'light'
      setDark(isDark)
    }
    apply()
    mode.addEventListener('change', apply)
    return () => mode.removeEventListener('change', apply)
  }, [theme])
  useEffect(() => {
    let socket: WebSocket | undefined,
      timer = 0,
      disposed = false
    const connect = () => {
      socket = eventsSocket()
      socket.onopen = () => {
        if (!disposed) setOnline(true)
      }
      socket.onmessage = (event) => {
        try {
          window.dispatchEvent(new CustomEvent('dsh:execution', { detail: JSON.parse(event.data) }))
        } catch {
          return
        }
      }
      socket.onclose = () => {
        if (!disposed) {
          setOnline(false)
          timer = window.setTimeout(connect, 4000)
        }
      }
    }
    if (ready) connect()
    return () => {
      disposed = true
      clearTimeout(timer)
      socket?.close()
    }
  }, [token, ready])
  const nav = (
    <>
      <Brand />
      <nav className="studio-nav" aria-label="主导航">
        {navigation.map(({ to, label, icon: Icon, group }) => (
          <div key={to} className={to === '/settings' ? 'nav-end' : ''}>
            {group && <div className="studio-nav-group">{group}</div>}
            <Link
              to={to}
              aria-label={label}
              aria-current={current?.to === to ? 'page' : undefined}
              data-tip={to === '/designer/new' ? '打开新建工作流画布' : '打开' + label}
              onClick={() => setDrawer(false)}
            >
              <Icon size={17} strokeWidth={1.8} aria-hidden />
              <span>{label}</span>
            </Link>
          </div>
        ))}
      </nav>
      <Link
        to="/settings"
        className="studio-host"
        onClick={() => setDrawer(false)}
        aria-label="查看服务状态"
        data-tip="查看 API、实时连接和 DSH 宿主状态"
      >
        <PlugZap size={17} />
        <span>
          {error ? '服务不可用' : !caps ? '连接中' : caps.dsh.available ? 'DSH 已连接' : '独立服务'}
          <small>{online && !error ? '实时更新已连接' : '实时更新未连接'}</small>
        </span>
        <i data-on={online && !error} />
      </Link>
    </>
  )
  const wide = pathname.startsWith('/designer/') || pathname.startsWith('/executions/')
  const toggle = mobile ? '打开导航' : compact ? '展开侧栏' : '收起侧栏'
  return (
    <div className="studio-shell" data-compact={compact && !mobile}>
      {!mobile && <aside className="studio-side">{nav}</aside>}
      {mobile && (
        <Dialog open={drawer} onOpenChange={setDrawer}>
          <DialogContent className="studio-side mobile-nav">
            <DialogTitle className="sr-only">导航</DialogTitle>
            <DialogDescription className="sr-only">切换工作区页面</DialogDescription>
            {nav}
          </DialogContent>
        </Dialog>
      )}
      <div className="studio-body">
        <header className="studio-top">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={toggle}
            data-tip={toggle}
            onClick={() => {
              if (mobile) setDrawer(true)
              else {
                localStorage.setItem('studio:rail', compact ? 'full' : 'compact')
                setCompact(!compact)
              }
            }}
          >
            {mobile ? <Menu /> : compact ? <PanelLeftOpen /> : <PanelLeftClose />}
          </Button>
          <span className="top-workspace">
            工作空间<span aria-hidden>/</span>
          </span>
          <strong>{current?.label}</strong>
          <div className="ml-auto flex items-center gap-2">
            <Link to="/settings" className="top-status" data-tip="查看服务连接状态" aria-label="服务状态">
              <i data-on={!!caps && !error} />
              {error ? 'API 离线' : caps ? 'API 在线' : '连接中'}
            </Link>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={dark ? '切换到浅色模式' : '切换到深色模式'}
              onClick={() => setTheme(dark ? 'light' : 'dark')}
            >
              {dark ? <Sun /> : <Moon />}
            </Button>
          </div>
        </header>
        <main className={'studio-content' + (wide ? ' workbench' : '')}>
          <PageBoundary key={pathname}>
            <Suspense
              fallback={
                <div className="p-6">
                  <PageLoading />
                </div>
              }
            >
              <Outlet context={{ online: online && ready }} />
            </Suspense>
          </PageBoundary>
        </main>
      </div>
      <AuthPrompt />
    </div>
  )
}
