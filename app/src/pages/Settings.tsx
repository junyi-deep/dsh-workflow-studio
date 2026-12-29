import { HelpTip } from '@/components/context-help'
import { DefaultWorkspace } from '@/components/workflow-workspace'
import { ManagedSkillsButton } from '@/components/managed-skills'
import { ChoiceSelect } from '@/components/choice-select'
import { useState } from 'react'
import { useOutletContext } from 'react-router'
import { CheckCircle2, CircleMinus, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ErrorState, PageLoading } from '@/components/page-state'
import { useApiData } from '@/hooks/use-api'
import { api, API_BASE, authToken, setToken } from '@/lib/api'
import { useStudioStore } from '@/lib/studio-store'
import { followsDshTheme } from '@/lib/studio-theme'
import type { Capabilities, DshResource } from '@/lib/types'

type AgentInfo = { parents?: DshResource[]; presets?: DshResource[]; reason?: string }
type BrowserInfo = { available: boolean; backend?: string; sessions?: number; reason?: string }
async function resources() {
  const caps = await api<Capabilities>('/capabilities')
  const errors: string[] = []
  async function load<T>(path: string, fallback: T, enabled = true) {
    if (!enabled) return fallback
    try {
      return await api<T>(path)
    } catch (e) {
      errors.push((e as Error).message)
      return fallback
    }
  }
  const [models, skills, agents, browser] = await Promise.all([
    load<DshResource[]>('/dsh/models', [], caps.dsh.available),
    load<DshResource[]>('/dsh/skills', [], caps.dsh.available),
    load<AgentInfo>('/dsh/agents', {}, caps.dsh.available),
    load<BrowserInfo>('/dsh/browser/status', { available: false }, caps.browser),
  ])
  return { caps, models, skills, agents, browser, errors }
}
export default function Settings() {
  const { theme, resolvedTheme, setTheme } = useStudioStore()
  const { online } = useOutletContext<{ online: boolean }>()
  const { data, loading, error, refresh } = useApiData(resources)
  const [zone, setZone] = useState(
    () => localStorage.getItem('studio:timezone') || Intl.DateTimeFormat().resolvedOptions().timeZone,
  )
  const zones = Array.from(new Set([zone, 'Asia/Shanghai', 'UTC', ...Intl.supportedValuesOf('timeZone')]))
  const caps = data?.caps
  const items: [string, boolean | undefined, string][] = [
    ['工作流 API', !!data && !error, API_BASE],
    ['实时更新', online, 'WebSocket'],
    ['DSH 宿主', caps?.dsh.available, caps?.dsh.version ?? caps?.dsh.reason ?? '插件模式'],
    [
      '模型',
      caps?.models,
      caps?.models
        ? data?.models.map((m) => m.name || m.id).join('、') || '模型适配器已就绪'
        : '需在 DSH 中配置模型',
    ],
    ['AI Copilot', caps?.copilot ?? caps?.models, '生成、修改、解释及故障诊断'],
    [
      'Agent',
      caps?.agents,
      (data?.agents.parents?.length ?? 0) + ' 个活动父会话 · ' + (data?.agents.presets?.length ?? 0) + ' 个预设',
    ],
    ['Skill', caps?.skills, data?.skills.map((m) => m.name || m.id).join('、') || '需要活动会话和可用模型'],
    [
      '浏览器',
      caps?.browser && data?.browser.available,
      data?.browser.reason ??
        (data?.browser.backend ?? 'Playwright') + ' · ' + (data?.browser.sessions ?? 0) + ' 个活动会话',
    ],
    ['浏览器录制', caps?.recorder && data?.browser.available, '录制和回放 Chromium 操作'],
    [
      '代码沙箱',
      caps?.sandbox,
      caps?.sandbox ? 'Docker 隔离环境 · JavaScript、TypeScript、Python' : '需配置 Docker 和 DSH_WORKFLOW_SANDBOX',
    ],
    ['凭据加密', caps?.credentials, caps?.credentials ? 'AES-256-GCM' : '需配置 DSH_WORKFLOW_MASTER_KEY'],
  ]
  return (
    <div className="studio-page max-w-[1040px]">
      <div className="page-heading">
        <div className="flex items-center gap-1.5">
          <h1>设置</h1>
          <HelpTip label="设置说明" text="调整工作区偏好，检查运行环境和服务连接。" />
        </div>
        <Button variant="outline" onClick={() => void refresh()}>
          <RefreshCw className={loading ? 'animate-spin' : ''} />
          刷新状态
        </Button>
      </div>
      <section className="panel">
        <div className="section-title">
          <div className="flex items-center gap-1">
            <h2>显示偏好</h2>
            <HelpTip label="时区说明" text="时区用于概览统计与执行时间显示。计划按各自配置的时区触发。" />
          </div>
        </div>
        <div className="form-grid px-5 pb-5">
          <label className="field">
            界面主题
            {followsDshTheme ? (
              <output className="host-theme">
                跟随 DSH（{resolvedTheme === 'dark' ? '深色' : '浅色'}），可在 DSH 设置中调整
              </output>
            ) : (
              <ChoiceSelect
                aria-label="界面主题"
                value={theme}
                onValueChange={(nextValue) => setTheme(nextValue as typeof theme)}
              >
                <option value="system">跟随系统</option>
                <option value="light">浅色</option>
                <option value="dark">深色</option>
              </ChoiceSelect>
            )}
          </label>
          <label className="field">
            工作区时区
            <ChoiceSelect
              aria-label="工作区时区"
              value={zone}
              onValueChange={(nextValue) => {
                localStorage.setItem('studio:timezone', nextValue)
                setZone(nextValue)
              }}
            >
              {zones.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </ChoiceSelect>
          </label>
        </div>
      </section>
      <DefaultWorkspace />
      <section className="panel">
        <div className="section-title">
          <div className="flex items-center gap-1">
            <h2>本机 Skill</h2>
            <HelpTip
              label="本机 Skill 说明"
              text="在 DSH、Claude Code 或 Codex 中调用已保存的工作流和浏览器脚本。工作流归入 dws-workflow，脚本归入 dws-browser。"
            />
          </div>
          <ManagedSkillsButton mode="settings" />
        </div>
      </section>
      {error && <ErrorState message={error.message} retry={() => void refresh()} />}
      {!data && loading ? (
        <PageLoading />
      ) : (
        <section className="panel">
          <div className="section-title">
            <h2>连接与能力</h2>
            {!window.__DSH_WORKFLOW_HOSTED__ &&
              (authToken() ? (
                <Button variant="outline" size="sm" onClick={() => setToken('')}>
                  清除访问令牌
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => window.dispatchEvent(new Event('studio:unauthorized'))}
                >
                  设置访问令牌
                </Button>
              ))}
          </div>
          {items.map(([label, enabled, detail]) => (
            <div className="setting-row" key={label}>
              <strong>{label}</strong>
              <span
                className={
                  'inline-flex gap-2 items-center ' + (enabled ? 'text-primary' : 'text-muted-foreground')
                }
              >
                {enabled ? <CheckCircle2 size={15} /> : <CircleMinus size={15} />}
                {enabled ? '可用' : '不可用'}
              </span>
              <span className="muted">{detail}</span>
            </div>
          ))}
          {data?.errors.map((message, i) => (
            <div key={i} className="notice m-3">
              {message}
            </div>
          ))}
        </section>
      )}
    </div>
  )
}
