import {
  Activity,
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  Clock3,
  FolderKanban,
  GitBranch,
  Plus,
  RefreshCw,
  Sparkles,
  SquareMousePointer,
  Workflow,
} from 'lucide-react'
import { Link } from 'react-router'
import { Button } from '@/components/ui/button'
import { PageLoading, ErrorState, EmptyState } from '@/components/page-state'
import { StatusBadge } from '@/components/status-badge'
import { useApiData, useLive } from '@/hooks/use-api'
import { api } from '@/lib/api'
import { formatDate, formatDuration } from '@/lib/format'
import type { DashboardStats } from '@/lib/types'

function Trend({ trend }: { trend: DashboardStats['trend'] }) {
  const peak = Math.max(1, ...trend.map((d) => d.total))
  const step = Math.ceil(peak / 4)
  const maximum = step * 4
  return (
    <section className="panel trend">
      <div className="section-title">
        <h2>执行趋势</h2>
        <div className="legend">
          <span>成功</span>
          <span>失败</span>
          <span>其他</span>
        </div>
      </div>
      <div className="plot">
        {[4, 3, 2, 1, 0].map((i) => (
          <div key={i} className="plot-line" style={{ bottom: i * 25 + '%' }}>
            <span>{i * step}</span>
          </div>
        ))}
        {trend.map((d, i) => {
          const tip =
            d.date +
            ' 共 ' +
            d.total +
            ' 次，成功 ' +
            d.success +
            ' 次，失败 ' +
            d.failed +
            ' 次，其他 ' +
            (d.total - d.success - d.failed) +
            ' 次'
          return (
            <div key={d.date} tabIndex={0} role="img" aria-label={tip} data-tip={tip} className="bar-group">
              {[d.success, d.failed, d.total - d.success - d.failed].map((v, j) => (
                <i key={j} style={{ height: (v / maximum) * 100 + '%' }} />
              ))}
              <span>{i === 6 ? '今天' : d.date.replace('-', '/')}</span>
            </div>
          )
        })}
        {!trend.some((d) => d.total) && <p className="plot-empty">最近 7 天暂无执行</p>}
      </div>
    </section>
  )
}

export default function Dashboard() {
  const zone = localStorage.getItem('studio:timezone') || Intl.DateTimeFormat().resolvedOptions().timeZone
  const { data, loading, error, refresh } = useApiData<DashboardStats>(
    () => api('/stats?timezone=' + encodeURIComponent(zone)),
    [zone],
  )
  useLive(refresh)
  const completed = (data?.success ?? 0) + (data?.failed ?? 0)
  const metrics = [
    { label: '工作流', value: data?.workflows, icon: FolderKanban, to: '/workflows' },
    { label: '今日执行', value: data?.todayRuns, icon: Activity, to: '/executions' },
    { label: '进行中', value: data?.running, icon: Clock3, to: '/executions?active=true' },
    {
      label: '成功率',
      value: completed ? data?.successRate.toFixed(1) + '%' : '—',
      icon: CheckCircle2,
      to: '/executions?state=SUCCESS',
    },
    { label: '已启用计划', value: data?.schedules, icon: CalendarClock, to: '/schedules' },
  ]
  const shortcuts = [
    { to: '/designer/new', icon: GitBranch, title: '画布设计', info: '从空白画布编排节点' },
    { to: '/designer/new?assistant=1', icon: Sparkles, title: 'AI 编排', info: '在画布里描述要完成的任务' },
    { to: '/recorder', icon: SquareMousePointer, title: '浏览器录制', info: '将网页操作转为流程' },
  ]
  return (
    <div className="studio-page overview">
      <div className="page-heading">
        <div>
          <h1>工作区概览</h1>
          <p>
            {new Intl.DateTimeFormat('zh-CN', {
              timeZone: zone,
              month: 'long',
              day: 'numeric',
              weekday: 'long',
            }).format(new Date())}{' '}
            · {zone}
          </p>
        </div>
        <div className="toolbar">
          <Button variant="outline" size="icon" aria-label="刷新概览" onClick={() => void refresh()}>
            <RefreshCw className={loading ? 'animate-spin' : ''} />
          </Button>
          <Button asChild>
            <Link to="/designer/new">
              <Plus />
              新建工作流
            </Link>
          </Button>
        </div>
      </div>
      {error && <ErrorState message={error.message} retry={() => void refresh()} />}
      {!data && loading ? (
        <PageLoading />
      ) : (
        data && (
          <>
            <div className="metrics panel">
              {metrics.map(({ label, value, icon: Icon, to }) => (
                <Link
                  key={label}
                  to={to}
                  data-tip={label === '成功率' ? '查看全部成功执行，成功率按成功和失败的总数计算' : '查看' + label}
                >
                  <span>
                    <Icon size={16} />
                    {label}
                  </span>
                  <strong>{value}</strong>
                </Link>
              ))}
            </div>
            <div className="dash-main">
              <Trend trend={data.trend} />
              <section className="panel shortcuts">
                <div className="section-title">
                  <h2>快速开始</h2>
                </div>
                {shortcuts.map(({ to, icon: Icon, title, info }) => (
                  <Link key={title} to={to} data-tip={info}>
                    <div className="control-icon">
                      <Icon size={18} />
                    </div>
                    <div>
                      <strong>{title}</strong>
                      <p className="muted">{info}</p>
                    </div>
                    <ChevronRight className="ml-auto text-muted-foreground" size={16} />
                  </Link>
                ))}
              </section>
            </div>
            <section className="panel dash-list">
              <div className="section-title">
                <h2>最近执行</h2>
                <Link className="text-link text-[13px]" to="/executions" data-tip="查看全部执行记录">
                  全部记录
                  <ArrowRight size={14} />
                </Link>
              </div>
              {data.recentRuns.length ? (
                <>
                  <div className="studio-table header">
                    <span>工作流名称</span>
                    <span>状态</span>
                    <span className="hide-small">执行时间</span>
                    <span className="hide-mid">耗时</span>
                    <span />
                  </div>
                  {data.recentRuns.slice(0, 6).map((run) => (
                    <Link
                      className="studio-table"
                      key={run.id}
                      to={'/executions/' + run.id}
                      data-tip={'查看执行详情 · ' + run.id.slice(0, 8)}
                    >
                      <div className="studio-name">
                        <Workflow size={17} className="text-muted-foreground shrink-0" />
                        <strong>{run.workflowName ?? run.workflowId}</strong>
                        <span className="muted">v{run.workflowVersion}</span>
                      </div>
                      <span>
                        <StatusBadge state={run.state} />
                      </span>
                      <time className="muted hide-small">{formatDate(run.createdAt)}</time>
                      <span className="muted hide-mid">{formatDuration(run.durationMs)}</span>
                      <ChevronRight size={15} className="text-muted-foreground hide-small" />
                    </Link>
                  ))}
                </>
              ) : (
                <EmptyState title="尚无执行记录" description="运行工作流后，可在这里查看状态、耗时和输出。" />
              )}
            </section>
          </>
        )
      )}
    </div>
  )
}
