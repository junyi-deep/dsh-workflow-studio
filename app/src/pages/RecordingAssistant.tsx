import { useState, useRef, useEffect } from 'react'
import { ArrowUp, Check, Compass, RotateCcw, Sparkles, Square, X } from 'lucide-react'
import { HelpTip } from '@/components/context-help'
import { ActionButton } from '@/components/action-button'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { api, ApiError, jsonBody } from '@/lib/api'
import { operationTitle, type Recording, validAddress } from '@/lib/recording'
import { useApiData } from '@/hooks/use-api'
import type { Capabilities } from '@/lib/types'
import { AutomationMode } from './AutomationMode'

export type RecordingPlan = {
  source: string
  summary: string
  recording: Recording
  controls?: number
  check?: { checked: number; missing: number[]; deferred: number }
  retried?: boolean
}
type Props = {
  recording: Recording
  address: string
  sessionId?: string
  selected: string
  failure?: number
  disabled: boolean
  preview?: RecordingPlan
  change: (plan?: RecordingPlan) => void
  apply: (next: Recording) => void
  undo?: () => void
  close: () => void
}
type Message = { role: 'user' | 'assistant'; text: string }
export function RecordingAssistant({
  recording,
  address,
  sessionId,
  selected,
  failure,
  disabled,
  preview,
  change,
  apply,
  undo,
  close,
}: Props) {
  const caps = useApiData<Capabilities>(() => api('/capabilities'))
  const [messages, setMessages] = useState<Message[]>([])
  const [prompt, write] = useState('')
  const [busy, setBusy] = useState('')
  const [problem, fail] = useState('')
  const [repair, setRepair] = useState(true)
  const request = useRef<AbortController | null>(null)
  const bottom = useRef<HTMLDivElement>(null)
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'nearest' })
  }, [busy, messages, problem, preview])
  const source = JSON.stringify([recording, address])
  const stale = preview && preview.source !== source
  const graph = preview?.recording ?? recording
  const step = graph.steps.find((s) => s.id === selected)
  const target = address || recording.initialUrl
  const canExplore = !!sessionId || validAddress(target ?? '')
  const offline = caps.error || (caps.data && !(caps.data.copilot ?? caps.data.models))
  const blocked = !!(disabled || busy || offline || stale)
  async function ask(explore = false) {
    const goal = prompt.trim() || (explore ? '分析页面控件，结合已有操作生成可复用的自动化方案。' : '')
    if (blocked || !goal) return
    const controller = new AbortController()
    request.current = controller
    const thread = [...messages, { role: 'user' as const, text: goal }]
    fail('')
    write('')
    setMessages(thread)
    setBusy(explore ? '正在探索页面、生成步骤并检查定位器…' : '正在编排操作步骤…')
    try {
      const result = await api<RecordingPlan>('/browser/recorder/assist', {
        method: 'POST',
        signal: controller.signal,
        ...jsonBody({
          recording: graph,
          prompt: thread
            .slice(-5)
            .map((t) => (t.role === 'user' ? '需求 ' : '回复 ') + t.text)
            .join('\\n')
            .slice(-8000),
          selectedId: step?.id,
          failure,
          explore,
          autoRepair: repair,
          url: target || undefined,
          sessionId: explore ? sessionId : undefined,
        }),
      })
      if (controller.signal.aborted) return
      setMessages([...thread, { role: 'assistant', text: result.summary }])
      if (result.recording) change({ ...result, source })
    } catch (err) {
      write(goal)
      setMessages(messages)
      fail(
        controller.signal.aborted
          ? '已停止生成。'
          : err instanceof ApiError && err.status === 404
            ? '请重新打开 DSH 以加载新版录制服务。'
            : (err as Error).message,
      )
    } finally {
      setBusy('')
    }
  }
  const header = (
    <header>
      <Sparkles aria-hidden size={16} />
      <h2>AI 录制助手</h2>
      <span className="flex-1" />
      <ActionButton
        label="关闭录制助手"
        tooltip="关闭助手，放弃未应用的预览"
        size="icon-sm"
        variant="ghost"
        onClick={close}
      >
        <X />
      </ActionButton>
    </header>
  )
  const standard = (
    <>
      <div className="assistant-thread pretty-scroll" aria-live="polite">
        {!messages.length && (
          <div className="assistant-start">
            <h2>
              想在网页上做什么？{' '}
              <HelpTip label="录制助手说明" text="描述操作，或在录制时探索当前页。生成的步骤会先显示在画布上。" />
            </h2>
            {(failure
              ? ['修复第 ' + failure + ' 步的定位器，保留其他操作']
              : graph.steps.length
                ? ['检查已有操作，补上必要的等待', '提取结果并截图']
                : ['搜索商品并提取列表标题', '等待表格出现后提取内容并截图']
            ).map((t) => (
              <button type="button" key={t} onClick={() => write(t)}>
                {t}
              </button>
            ))}
          </div>
        )}
        {messages.map((m, i) => (
          <p className={'turn ' + m.role} key={i}>
            {m.text}
          </p>
        ))}
        {busy && <p role="status">{busy}</p>}
        {preview && (
          <section className="rec-ai-plan">
            <h3>画布预览 · {preview.recording.steps.length} 步</h3>
            {preview.check && (
              <p>
                发现 {preview.controls} 个控件，检测 {preview.check.checked} 个定位器
                {preview.retried ? ' · 已重试一次' : ''}。
                {preview.check.deferred ? '后续 ' + preview.check.deferred + ' 项需实际回放。' : ''}
              </p>
            )}
            {!!preview.check?.missing.length && (
              <p className="notice">第 {preview.check.missing.join('、')} 步未唯一匹配，请调整后再回放。</p>
            )}
            <details>
              <summary data-tip="查看提案步骤和元素定位方式">核对操作</summary>
              <ol>
                {preview.recording.steps.map((s, i) => (
                  <li key={s.id}>
                    {i + 1}. {operationTitle(s)} {s.locator?.value || s.url}
                    {s.sensitive ? ' · 敏感输入' : s.value !== undefined ? ' · ' + String(s.value) : ''}
                  </li>
                ))}
              </ol>
            </details>
            {(sessionId || stale) && (
              <p className="notice">
                {stale ? '录制内容已变化，请放弃预览并重新生成。' : '请先停止录制，再应用到草稿。'}
              </p>
            )}
            <div className="toolbar">
              <ActionButton
                size="sm"
                label="应用到录制"
                tooltip="替换录制草稿，保留一次撤销，不执行网页操作"
                disabled={!!(sessionId || stale || busy || disabled)}
                onClick={() => apply(preview.recording)}
              >
                <Check />
                应用到录制
              </ActionButton>
              <Button variant="outline" size="sm" disabled={!!busy} onClick={() => change()}>
                放弃预览
              </Button>
            </div>
          </section>
        )}
        {undo && !preview && (
          <ActionButton
            size="sm"
            variant="outline"
            label="撤销 AI 录制"
            tooltip="恢复应用前的录制草稿"
            disabled={!!busy || disabled}
            onClick={undo}
          >
            <RotateCcw />
            撤销 AI 录制
          </ActionButton>
        )}
        {problem && (
          <p role="alert" className="text-destructive">
            {problem}
          </p>
        )}
        <div ref={bottom} />
      </div>
      <div className="composer">
        {offline && <p className="notice">请先在 DSH 连接可直接调用的模型。</p>}
        {step && (
          <p className="mention-target">
            当前步骤 · {operationTitle(step)} {step.locator?.value}
          </p>
        )}
        <Textarea
          aria-label="描述浏览器操作"
          placeholder="描述目标和操作顺序…"
          maxLength={5000}
          value={prompt}
          onChange={(e) => write(e.target.value)}
          readOnly={!!busy}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              void ask()
            }
          }}
        />
        <label className="ai-option" data-tip="定位器未匹配或步骤无效时让模型修正一次">
          <input
            type="checkbox"
            checked={repair}
            onChange={(e) => setRepair(e.target.checked)}
            disabled={!!busy}
          />
          自动修复一次
        </label>
        <div className="toolbar">
          <ActionButton
            size="sm"
            variant="outline"
            label="自动探索"
            tooltip={
              canExplore
                ? '读取可见控件标签和定位器交给模型，不点击或填写表单'
                : '先填写网址，或开始录制后打开目标页面'
            }
            disabled={blocked || !canExplore}
            onClick={() => void ask(true)}
          >
            <Compass />
            自动探索
          </ActionButton>
          <span className="flex-1" />
          {busy ? (
            <ActionButton
              size="sm"
              label="停止生成"
              tooltip="取消本次请求"
              onClick={() => request.current?.abort()}
            >
              <Square />
              停止
            </ActionButton>
          ) : (
            <ActionButton
              size="sm"
              label="生成步骤"
              tooltip="根据需求和现有步骤编排草稿（⌘ / Ctrl + Enter）"
              disabled={blocked || !prompt.trim()}
              onClick={() => void ask()}
            >
              <ArrowUp />
              生成步骤
            </ActionButton>
          )}
        </div>
      </div>
      <p className="rec-ai-note">
        {sessionId
          ? '探索会将当前页可见控件标签与定位器交给模型。'
          : canExplore
            ? '探索会另开起始页，将控件标签与定位器交给模型。'
            : '填写起始网址或连接录制页面后可探索。'}
        不会自动点击或提交。
      </p>
    </>
  )
  return (
    <aside className="rec-ai" aria-label="录制助手">
      {header}
      <AutomationMode address={target} busy={!!busy || disabled} recording={!!sessionId}>
        {standard}
      </AutomationMode>
    </aside>
  )
}
