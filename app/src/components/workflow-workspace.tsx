import { useState } from 'react'
import { Link } from 'react-router'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { api, post } from '@/lib/api'
import { useApiData } from '@/hooks/use-api'
import type { WorkflowDefinition } from '@/lib/types'
import { ActionButton } from './action-button'
import { ChoiceSelect } from './choice-select'
import { HelpTip } from './context-help'

interface Workspace {
  id: string
  title: string
  path?: string
  sessions: { id: string; title: string; engine?: string }[]
}
interface Directory {
  available: boolean
  defaultId: string | null
  automatic: Record<string, string>
  items: Workspace[]
}
function useDirectory(id?: string) {
  return useApiData<Directory>(
    () => api('/dsh/workspaces' + (id ? '?workflowId=' + encodeURIComponent(id) : '')),
    [id],
  )
}

function options(items: Workspace[]) {
  return items.map((item) => (
    <option key={item.id} value={item.id}>
      {items.filter((w) => w.title === item.title).length > 1
        ? item.title + ' · ' + (item.path || item.id)
        : item.title}
    </option>
  ))
}
function Refresh({ loading, refresh }: { loading: boolean; refresh: () => void }) {
  return (
    <ActionButton
      variant="ghost"
      size="icon-sm"
      loading={loading}
      label="刷新工作区"
      tooltip="重新读取 DSH 工作区与主会话"
      onClick={refresh}
    >
      <RefreshCw aria-hidden />
    </ActionButton>
  )
}

export function DefaultWorkspace() {
  const { data, loading, error, refresh, setData } = useDirectory()
  const [saving, setSaving] = useState(false)
  const selected = data?.items.find((item) => item.id === data.defaultId)
  const missing = !!data?.defaultId && !selected
  async function save(workspaceId: string) {
    if (!data) return
    setSaving(true)
    try {
      const result = await post<{ defaultId: string | null }>(
        '/dsh/workspaces/default',
        { workspaceId: workspaceId || null },
        'PATCH',
      )
      setData({ ...data, ...result })
      toast.success('已保存默认工作区')
    } catch (e) {
      toast.error((e as Error).message)
      void refresh(true)
    } finally {
      setSaving(false)
    }
  }
  return (
    <section className="panel">
      <div className="section-title">
        <div className="flex items-center gap-1">
          <h2>工作流运行环境</h2>
          <HelpTip
            label="工作流运行环境说明"
            text="首次执行 Agent 或 Skill 节点时，会在所选工作区创建与工作流同名的主会话。后续执行复用该会话。工作流可单独指定工作区或绑定已有会话。"
          />
        </div>
        <Refresh loading={loading || saving} refresh={() => void refresh()} />
      </div>
      <div className="space-y-2 px-5 pb-5">
        {error ? (
          <p role="alert" className="text-destructive">
            {error.message}
          </p>
        ) : !data && loading ? (
          <p className="muted">正在读取工作区…</p>
        ) : !data?.available && !missing ? (
          <p className="muted">当前宿主没有提供工作区与会话服务。请在 DSH 中打开工作台。</p>
        ) : (
          <>
            <div className="field max-w-lg">
              默认工作区
              <ChoiceSelect
                aria-label="默认工作区"
                disabled={saving || loading}
                value={data?.defaultId || ''}
                onValueChange={(id) => void save(id)}
                data-tip="设置所有未单独指定工作区的工作流在何处执行 Agent 和 Skill"
              >
                <option value="">不指定 · 沿用节点的父会话</option>
                {missing && (
                  <option disabled value={data?.defaultId ?? ''}>
                    原工作区不可用
                  </option>
                )}
                {options(data?.items ?? [])}
              </ChoiceSelect>
            </div>
            {selected?.path && <p className="muted break-all">{selected.path}</p>}
            {!data?.items.length && <p className="muted">在 DSH 中添加工作区后，点刷新即可选择。</p>}
          </>
        )}
      </div>
    </section>
  )
}

type Settings = WorkflowDefinition['settings']
export function WorkflowWorkspace({
  id,
  settings,
  onChange,
}: {
  id?: string
  settings: Settings
  onChange: (next: Settings) => void
}) {
  const { data, loading, error, refresh } = useDirectory(id)
  if (!data?.available && !settings.workspaceId && !settings.sessionId && !error) return null
  const inherited = data?.items.find((w) => w.id === data.defaultId)
  const selectedId = settings.workspaceId || data?.defaultId
  const selected = data?.items.find((w) => w.id === selectedId)
  const sessions = selected?.sessions ?? []
  const pinned = settings.sessionId
  const unknownPin = pinned && !sessions.some((s) => s.id === pinned)
  const automatic = selectedId ? data?.automatic[selectedId] : undefined
  const created = sessions.find((s) => s.id === automatic)
  function choose(workspaceId?: string, sessionId?: string) {
    const next = { ...settings }
    if (workspaceId) next.workspaceId = workspaceId
    else delete next.workspaceId
    if (sessionId) next.sessionId = sessionId
    else delete next.sessionId
    onChange(next)
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">执行工作区</span>
        <Refresh loading={loading} refresh={() => void refresh()} />
      </div>
      {error && (
        <p className="graph-error" role="alert">
          {error.message}
        </p>
      )}
      <ChoiceSelect
        aria-label="工作流工作区"
        data-tip="选择本工作流的执行目录，切换后将清除原会话绑定"
        value={settings.workspaceId || ''}
        disabled={loading}
        onValueChange={(value) => choose(value)}
      >
        <option value="">{'跟随默认 · ' + (inherited?.title || (data?.defaultId ? '不可用' : '未指定'))}</option>
        {settings.workspaceId && !selected && (
          <option disabled value={settings.workspaceId}>
            原工作区不可用
          </option>
        )}
        {options(data?.items ?? [])}
      </ChoiceSelect>
      {selected?.path && <p className="text-xs text-muted-foreground break-all">{selected.path}</p>}
      {selectedId && !selected && !loading && (
        <p className="graph-error">
          工作区已不可用，请重新选择或修改
          <Link className="text-link" to="/settings">
            默认工作区
          </Link>
          。
        </p>
      )}
      {(selected || pinned) && (
        <>
          <div className="field">
            <div className="flex items-center gap-1">
              绑定会话
              <HelpTip
                label="绑定会话说明"
                text={
                  pinned
                    ? '已固定工作区和会话，不更改所选会话的名称。节点明确指定的父会话优先。'
                    : '执行 Agent 或 Skill 时，按工作流和工作区复用主会话。节点明确指定的父会话优先。'
                }
              />
            </div>
            <ChoiceSelect
              aria-label="绑定会话"
              data-tip="自动创建并复用同名主会话，或绑定工作区现有主会话"
              value={pinned || ''}
              disabled={loading}
              onValueChange={(value) => choose(value ? (selectedId ?? undefined) : settings.workspaceId, value)}
            >
              <option value="" data-agent={created?.engine}>
                {created
                  ? ['自动复用', created.engine, created.title].filter(Boolean).join(' · ')
                  : '自动创建并复用同名会话'}
              </option>
              {unknownPin && (
                <option value={pinned} disabled>
                  原会话不可用
                </option>
              )}
              {sessions.map((s) => (
                <option key={s.id} value={s.id} data-agent={s.engine}>
                  {[s.engine, s.title, s.title === s.id ? undefined : s.id.slice(-8)].filter(Boolean).join(' · ')}
                </option>
              ))}
            </ChoiceSelect>
          </div>
          {unknownPin && <p className="graph-error">会话已归档或移除，请重新绑定。</p>}
        </>
      )}
      {!selectedId && !pinned && (
        <p className="muted">
          选择工作区即可自动建立会话，也可在
          <Link className="text-link" to="/settings">
            设置
          </Link>
          中指定默认工作区。
        </p>
      )}
    </div>
  )
}
