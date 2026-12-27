import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  CircleStop,
  Code2,
  Download,
  Globe2,
  LockKeyhole,
  MousePointerClick,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { ActionButton } from '@/components/action-button'
import { RecordingInsert } from '@/components/recording-insert'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useApiData } from '@/hooks/use-api'
import { api, downloadText, jsonBody, post } from '@/lib/api'
import {
  emptyList,
  locatorKinds,
  needsSecret,
  protectStep,
  reconcile,
  type Generated,
  type Locator,
  type RecorderStep,
  type Recording,
  type StepList,
} from '@/lib/recording'
import './recorder.css'

type Status = { available: boolean; reason: string | null; backend: string; sessions: number }
type Replay = { replayId: string; status: string; stepsExecuted: number }
type Capture = { sessionId: string; replacing?: string }
type Draft = { list: StepList; url: string; startedAt: string; dirty: boolean }
type Modal = 'replace' | 'replay' | 'insert' | 'clear' | 'new' | null
const endpoint = '/browser/recorder/'
const labels: Record<string, string> = {
  navigate: '打开网页',
  click: '点击',
  'double-click': '双击',
  fill: '填写输入框',
  type: '逐字输入',
  select: '选择选项',
  check: '勾选状态',
}
const message = (cause: unknown) => (cause instanceof Error ? cause.message : '请求失败，请稍后重试')
const blank = (url = 'https://example.com/'): Draft => ({
  url,
  startedAt: new Date().toISOString(),
  list: emptyList(),
  dirty: false,
})

// Keep the editable recording across client-side navigation in this tab.
// Replay secrets are component-local and never enter the draft.
let cached: Draft | undefined
function release(sessionId: string) {
  return api<{ recording: Recording }>(endpoint + 'stop', {
    method: 'POST',
    keepalive: true,
    ...jsonBody({ sessionId }),
  })
}

export default function BrowserRecorder() {
  const navigate = useNavigate()
  const {
    data: status,
    loading,
    error: statusError,
    refresh,
  } = useApiData<Status>(() => api('/dsh/browser/status'))
  const [draft, setDraft] = useState<Draft>(() => cached ?? blank())
  const [capture, setCapture] = useState<Capture | null>(null)
  const [candidates, setCandidates] = useState<RecorderStep[]>([])
  const [candidateId, setCandidateId] = useState('')
  const [modal, setModal] = useState<Modal>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [pollError, setPollError] = useState('')
  const [generationError, setGenerationError] = useState('')
  const [generated, setGenerated] = useState<{ source: Recording; result: Generated } | null>(null)
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [replayed, setReplayed] = useState<{ source: Recording; result: Replay } | null>(null)
  const [tab, setTab] = useState<'script' | 'commands'>('script')
  const session = useRef<Capture | null>(null)
  const mounted = useRef(false)
  const { steps } = draft.list
  const replacing = capture?.replacing
  const recording = useMemo<Recording>(
    () => ({
      version: '1.0',
      name: 'Browser recording',
      startedAt: draft.startedAt,
      initialUrl: steps[0]?.operation === 'navigate' ? steps[0].url : undefined,
      steps,
    }),
    [draft.startedAt, steps],
  )
  const result = generated?.source === recording ? generated.result : null
  const sensitive = result?.steps.filter(needsSecret) ?? []
  const replayResult = replayed?.source === recording ? replayed.result : null
  const warning =
    error ||
    pollError ||
    generationError ||
    statusError?.message ||
    (status && !status.available ? status.reason : '')
  const runnable = !!result && !!steps.length && !capture && !busy && status?.available

  useEffect(() => {
    cached = draft
  }, [draft])
  useEffect(() => {
    mounted.current = true
    function closeSession() {
      const current = session.current
      session.current = null
      if (current) void release(current.sessionId).catch(() => {})
    }
    window.addEventListener('pagehide', closeSession)
    return () => {
      mounted.current = false
      window.removeEventListener('pagehide', closeSession)
      closeSession()
    }
  }, [])
  useEffect(() => {
    if (!draft.dirty && !capture) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [draft.dirty, capture])
  useEffect(() => {
    if (!capture) return
    let active = true
    let timer: number
    async function poll() {
      try {
        const next = await api<RecorderStep[]>(
          endpoint + 'steps?sessionId=' + encodeURIComponent(capture!.sessionId),
        )
        if (!active || session.current !== capture) return
        setPollError('')
        if (capture!.replacing) setCandidates(next.map(protectStep))
        else
          setDraft((old) => {
            const list = reconcile(old.list, next)
            return list === old.list ? old : { ...old, list, dirty: true }
          })
      } catch (cause) {
        if (active) setPollError('读取最新步骤失败，已保留编辑内容。' + message(cause))
      } finally {
        if (active) timer = window.setTimeout(() => void poll(), 900)
      }
    }
    void poll()
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [capture])
  useEffect(() => {
    setGenerationError('')
    if (!recording.steps.length) return
    if (recording.steps[0].operation !== 'navigate') {
      setGenerationError('请将打开网页步骤移到第一位，再生成脚本或回放。')
      return
    }
    if (recording.steps.some((step) => step.locator && !step.locator.value.trim())) {
      setGenerationError('请填写所有步骤的定位值。')
      return
    }
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void api<Generated>(endpoint + 'generate', {
        method: 'POST',
        ...jsonBody({ recording }),
        signal: controller.signal,
      })
        .then((value) => {
          if (!controller.signal.aborted) setGenerated({ source: recording, result: value })
        })
        .catch((cause) => {
          if (!controller.signal.aborted) setGenerationError('无法生成脚本。' + message(cause))
        })
    }, 250)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [recording])

  function edit(id: string, transform: (items: RecorderStep[]) => RecorderStep[]) {
    setDraft((old) => ({
      ...old,
      dirty: true,
      list: { ...old.list, edited: new Set([...old.list.edited, id]), steps: transform(old.list.steps) },
    }))
  }
  function patch(id: string, changes: Partial<RecorderStep>) {
    edit(id, (items) => items.map((step) => (step.id === id ? protectStep({ ...step, ...changes }) : step)))
  }
  function move(id: string, offset: number) {
    edit(id, (items) => {
      const from = items.findIndex((item) => item.id === id)
      const to = from + offset
      if (from < 0 || to < 0 || to >= items.length) return items
      const next = [...items]
      next.splice(to, 0, ...next.splice(from, 1))
      return next
    })
  }
  async function start(step?: RecorderStep) {
    const url = (step?.url || (recording.initialUrl && step && recording.initialUrl) || draft.url).trim()
    setError('')
    setPollError('')
    setBusy('start')
    setModal(null)
    try {
      if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) throw new Error('请填写有效的 HTTP 或 HTTPS 网址')
      const info = await post<{ sessionId: string; initialUrl?: string }>(endpoint + 'start', { url })
      if (!mounted.current) {
        await release(info.sessionId)
        return
      }
      const next = { sessionId: info.sessionId, replacing: step?.id }
      session.current = next
      if (!step) setDraft(blank(info.initialUrl ?? url))
      else {
        setCandidateId('')
        setCandidates([])
        setModal('replace')
      }
      setCapture(next)
      await refresh(true)
    } catch (cause) {
      setError(message(cause))
    } finally {
      setBusy('')
    }
  }
  async function stop(replace = false) {
    const current = session.current
    if (!current) return
    setBusy('stop')
    setError('')
    try {
      const { recording: final } = await release(current.sessionId)
      session.current = null
      setCapture(null)
      setPollError('')
      setModal(null)
      if (!current.replacing) {
        setDraft((old) => ({ ...old, list: reconcile(old.list, final.steps), dirty: true }))
      } else if (replace) {
        const step = final.steps.find((item) => item.id === candidateId)
        if (!step) throw new Error('所选步骤已更新，请重新录制。原步骤仍保留。')
        const target = current.replacing
        edit(target, (items) =>
          items.map((item) => (item.id === target ? protectStep({ ...step, id: target }) : item)),
        )
        toast.success('已替换所选步骤')
      }
    } catch (cause) {
      setError(message(cause))
    } finally {
      await refresh(true)
      setBusy('')
    }
  }
  async function replay() {
    if (!result) return
    setBusy('replay')
    setError('')
    setReplayed(null)
    setModal(null)
    try {
      const replay = await post<Replay>(endpoint + 'replay', {
        steps: result.recording,
        input: { values: secrets },
      })
      setReplayed({ source: recording, result: replay })
      toast.success('已回放 ' + replay.stepsExecuted + ' 个步骤')
    } catch (cause) {
      setError(message(cause))
    } finally {
      setSecrets({})
      await refresh(true)
      setBusy('')
    }
  }
  function download() {
    if (!result) return
    if (tab === 'script') downloadText('dsh-recording.mjs', result.script, 'text/javascript')
    else downloadText('dsh-browser-nodes.json', JSON.stringify(result.commands, null, 2))
    setDraft((old) => ({ ...old, dirty: false }))
  }
  function close() {
    if (busy) return
    if (modal === 'replace') void stop(false)
    else {
      setModal(null)
      setSecrets({})
    }
  }
  return (
    <div className="studio-page recorder">
      <div className="page-heading">
        <div>
          <h1>浏览器录制</h1>
          <p>在独立 Chromium 窗口操作，生成可回放的脚本或工作流节点。</p>
        </div>
        <div className="toolbar">
          <span className="recorder-status">
            <i data-ok={!!status?.available} />
            {status?.available ? 'Chromium 可用' : loading ? '检查浏览器…' : '浏览器不可用'}
          </span>
          <ActionButton
            label="刷新录制器状态"
            tooltip="检查浏览器和活动会话"
            loading={loading}
            variant="outline"
            size="icon-sm"
            onClick={() => void refresh()}
          >
            <RefreshCw aria-hidden />
          </ActionButton>
        </div>
      </div>
      {warning && (
        <div
          role="alert"
          className="rounded-xl bg-[var(--yi-danger-soft)] px-4 py-3 text-sm text-[var(--yi-danger)]"
        >
          {warning}
        </div>
      )}
      <section className="panel recorder-control" aria-label="录制控制">
        <label className="field flex-1" htmlFor="recorder-url">
          起始 URL
          <span className="relative block">
            <Globe2
              aria-hidden
              className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              id="recorder-url"
              className="pl-9"
              type="url"
              placeholder="https://example.com/"
              value={draft.url}
              disabled={!!capture || !!busy}
              onChange={(e) => setDraft({ ...draft, url: e.target.value })}
            />
          </span>
        </label>
        <div className="toolbar">
          {!capture ? (
            <Button
              data-tip="打开独立浏览器并开始采集操作"
              disabled={!!busy || !status?.available}
              onClick={() => (draft.dirty && steps.length ? setModal('new') : void start())}
            >
              <Play aria-hidden />
              {busy === 'start' ? '正在启动…' : '开始录制'}
            </Button>
          ) : (
            <Button
              data-tip="保留编辑内容，停止采集并关闭浏览器"
              variant="destructive"
              disabled={!!busy}
              onClick={() => void stop()}
            >
              <CircleStop aria-hidden />
              {busy === 'stop' ? '正在停止…' : '停止并关闭'}
            </Button>
          )}
        </div>
        <div className="recorder-meta">
          <span role="status">
            {capture
              ? replacing
                ? '正在重录单步'
                : '正在录制'
              : steps.length
                ? '录制已生成，可继续编辑'
                : '等待录制'}
          </span>
          <span>{status?.sessions ?? 0} 个活动会话</span>
          {draft.dirty && <span>草稿仅在当前标签页保留</span>}
        </div>
      </section>

      <div className="recorder-layout">
        <section className="panel recorder-column" aria-label="录制步骤">
          <header>
            <h2>
              操作步骤 <span className="recorder-count">{steps.length}</span>
            </h2>
            <Button
              data-tip="清空当前录制草稿"
              variant="ghost"
              size="sm"
              disabled={!steps.length || !!capture || !!busy}
              onClick={() => setModal('clear')}
            >
              <Trash2 aria-hidden />
              清空
            </Button>
          </header>
          {!steps.length ? (
            <div className="recorder-blank">
              <MousePointerClick aria-hidden />
              <h3>{capture ? '等待浏览器操作' : '尚未录制步骤'}</h3>
              <p>
                {capture
                  ? '切换到录制窗口，点击页面或填写表单。'
                  : '输入起始网址后开始录制。点击、输入和跳转将在这里按顺序显示。'}
              </p>
            </div>
          ) : (
            <div className="pretty-scroll recorder-steps">
              {steps.map((step, i) => (
                <article key={step.id}>
                  <div className="recorder-step-title">
                    <span className="recorder-number">{i + 1}</span>
                    <strong>{labels[step.operation] ?? step.operation}</strong>
                    <code>{step.operation}</code>
                    <div className="ml-auto flex">
                      <ActionButton
                        label={'上移步骤 ' + (i + 1)}
                        tooltip="将这一步提前"
                        variant="ghost"
                        size="icon-sm"
                        disabled={!i || !!busy}
                        onClick={() => move(step.id, -1)}
                      >
                        <ArrowUp aria-hidden />
                      </ActionButton>
                      <ActionButton
                        label={'下移步骤 ' + (i + 1)}
                        tooltip="将这一步后移"
                        variant="ghost"
                        size="icon-sm"
                        disabled={i === steps.length - 1 || !!busy}
                        onClick={() => move(step.id, 1)}
                      >
                        <ArrowDown aria-hidden />
                      </ActionButton>
                      <ActionButton
                        label={'重录步骤 ' + (i + 1)}
                        tooltip="重新打开页面，选择一项操作替换这一步"
                        variant="ghost"
                        size="icon-sm"
                        disabled={!!capture || !!busy || !status?.available}
                        onClick={() => void start(step)}
                      >
                        <RotateCcw aria-hidden />
                      </ActionButton>
                      <ActionButton
                        label={'删除步骤 ' + (i + 1)}
                        tooltip="移除这一步，继续录制时不会恢复"
                        variant="ghost"
                        size="icon-sm"
                        disabled={!!busy}
                        onClick={() => edit(step.id, (items) => items.filter((s) => s.id !== step.id))}
                      >
                        <Trash2 aria-hidden />
                      </ActionButton>
                    </div>
                  </div>
                  {step.operation === 'navigate' && (
                    <label className="field">
                      页面地址
                      <Input
                        value={step.url ?? ''}
                        onChange={(e) => patch(step.id, { url: e.target.value, network: undefined })}
                      />
                    </label>
                  )}
                  {step.network && (
                    <details>
                      <summary data-tip="展开主文档请求与响应状态">
                        HTTP {step.network.status ?? '—'} · {step.network.method} ·{' '}
                        {step.network.resourceType ?? 'document'}
                      </summary>
                      <p className="break-all">{step.network.url}</p>
                    </details>
                  )}
                  {step.locator && (
                    <div className="recorder-locator">
                      <label className="field">
                        定位方式
                        <select
                          className="recorder-select"
                          aria-label={'步骤 ' + (i + 1) + ' 定位方式'}
                          data-tip="选择 Playwright 定位方法"
                          value={step.locator.kind}
                          onChange={(e) =>
                            patch(step.id, {
                              locator: { kind: e.target.value as Locator['kind'], value: step.locator!.value },
                            })
                          }
                        >
                          {locatorKinds.map((kind) => (
                            <option key={kind}>{kind}</option>
                          ))}
                        </select>
                      </label>
                      <label className="field">
                        定位值
                        <Input
                          value={step.locator.value}
                          onChange={(e) =>
                            patch(step.id, { locator: { ...step.locator!, value: e.target.value } })
                          }
                        />
                      </label>
                    </div>
                  )}
                  {step.locator?.kind === 'getByRole' && (
                    <label className="field">
                      可访问名称
                      <Input
                        value={String(step.locator.options?.name ?? '')}
                        onChange={(e) =>
                          patch(step.id, {
                            locator: {
                              ...step.locator!,
                              options: { ...step.locator!.options, name: e.target.value || undefined },
                            },
                          })
                        }
                      />
                    </label>
                  )}
                  {needsSecret(step) ? (
                    <p className="flex items-center gap-1.5">
                      <LockKeyhole className="size-3.5" aria-hidden />
                      已脱敏，回放时重新输入
                    </p>
                  ) : (
                    ['fill', 'type', 'select'].includes(step.operation) && (
                      <label className="field">
                        {Array.isArray(step.value) ? '多个选项，每行一个' : '输入值'}
                        {Array.isArray(step.value) ? (
                          <textarea
                            value={step.value.join('\n')}
                            onChange={(e) => patch(step.id, { value: e.target.value.split('\n') })}
                          />
                        ) : (
                          <Input
                            value={String(step.value ?? '')}
                            onChange={(e) => patch(step.id, { value: e.target.value })}
                          />
                        )}
                      </label>
                    )
                  )}
                  {step.operation === 'check' && (
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={step.value !== false}
                        onChange={(e) => patch(step.id, { value: e.target.checked })}
                      />
                      勾选
                    </label>
                  )}
                </article>
              ))}
            </div>
          )}
        </section>
        <section className="panel recorder-column" aria-label="生成与回放">
          <header>
            <div className="recorder-tabs">
              <Button
                size="sm"
                variant={tab === 'script' ? 'secondary' : 'ghost'}
                aria-pressed={tab === 'script'}
                onClick={() => setTab('script')}
              >
                Playwright 脚本
              </Button>
              <Button
                size="sm"
                variant={tab === 'commands' ? 'secondary' : 'ghost'}
                aria-pressed={tab === 'commands'}
                onClick={() => setTab('commands')}
              >
                节点 JSON
              </Button>
            </div>
            <ActionButton
              tooltip={tab === 'script' ? '下载 Playwright 脚本' : '下载 Browser 节点 JSON'}
              label="下载生成结果"
              variant="ghost"
              size="icon-sm"
              disabled={!result}
              onClick={download}
            >
              <Download aria-hidden />
            </ActionButton>
          </header>
          {result ? (
            <textarea
              className="recorder-source pretty-scroll"
              aria-label={tab === 'script' ? '生成的 Playwright 脚本' : '生成的 Browser 节点序列'}
              readOnly
              spellCheck={false}
              value={tab === 'script' ? result.script : JSON.stringify(result.commands, null, 2)}
            />
          ) : (
            <div className="recorder-blank">
              <Code2 aria-hidden />
              <h3>{steps.length ? (generationError ? '请检查步骤' : '正在生成…') : '录制结果将在这里显示'}</h3>
              <p>编辑步骤后自动更新预览。敏感输入只在回放时使用。</p>
            </div>
          )}
          {replayResult && (
            <p role="status" className="mx-4 rounded-lg bg-[var(--yi-success-soft)] p-3 text-sm">
              回放 {replayResult.status} · {replayResult.stepsExecuted} 步
            </p>
          )}
          <footer className="toolbar">
            <Button
              variant="outline"
              disabled={!runnable}
              data-tip="停止录制后，在新浏览器会话中执行当前步骤"
              onClick={() => setModal('replay')}
            >
              <Play aria-hidden />
              {busy === 'replay' ? '正在回放…' : '在独立浏览器回放'}
            </Button>
            <Button
              data-tip="选择工作流和插入位置，预览更改后保存新版本"
              disabled={!result || !!capture || !!busy}
              onClick={() => setModal('insert')}
            >
              <Plus aria-hidden />
              插入现有工作流
            </Button>
          </footer>
        </section>
      </div>
      {modal === 'insert' && result && (
        <RecordingInsert
          data={result}
          close={close}
          saved={(saved) => {
            cached = undefined
            toast.success('已保存为 v' + saved.version)
            navigate('/designer/' + saved.id)
          }}
        />
      )}
      <Dialog
        open={!!modal && modal !== 'insert'}
        onOpenChange={(open) => {
          if (!open) close()
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-y-auto">
          {modal === 'replace' ? (
            <>
              <DialogHeader>
                <DialogTitle>重录单个步骤</DialogTitle>
                <DialogDescription>
                  在新窗口中操作，再选中需要的步骤。只替换原位置，其他操作会丢弃。
                </DialogDescription>
              </DialogHeader>
              <div className="max-h-60 space-y-2 overflow-auto">
                {!candidates.length && <p className="text-sm text-muted-foreground">等待录制窗口中的操作…</p>}
                {candidates.map((step) => (
                  <label
                    key={step.id}
                    className="flex cursor-pointer items-center gap-3 rounded-lg border p-3 text-sm"
                  >
                    <input
                      type="radio"
                      checked={candidateId === step.id}
                      onChange={() => setCandidateId(step.id)}
                    />
                    <span className="min-w-0 break-all">
                      {labels[step.operation]} · {step.locator?.value ?? step.url}
                    </span>
                  </label>
                ))}
              </div>
              {error && <p role="alert">{error}</p>}
              <DialogFooter>
                <Button variant="outline" disabled={!!busy} onClick={close}>
                  保留原步骤
                </Button>
                <Button
                  disabled={!!busy || !candidates.some((c) => c.id === candidateId)}
                  onClick={() => void stop(true)}
                >
                  替换此步骤
                </Button>
              </DialogFooter>
            </>
          ) : modal === 'replay' ? (
            <>
              <DialogHeader>
                <DialogTitle>回放 {steps.length} 个步骤</DialogTitle>
                <DialogDescription>
                  操作将作用于真实网页。请确认目标地址和操作内容。输入值只用于本次回放。
                </DialogDescription>
              </DialogHeader>
              <p className="break-all rounded-lg bg-muted p-3 text-sm">{recording.initialUrl}</p>
              {sensitive.map((step) => (
                <label className="field" key={step.id}>
                  步骤 {steps.findIndex((s) => s.id === step.id) + 1} · {step.locator?.value}
                  <Input
                    type="password"
                    autoComplete="new-password"
                    value={secrets[step.id] ?? ''}
                    onChange={(e) => setSecrets({ ...secrets, [step.id]: e.target.value })}
                  />
                </label>
              ))}
              <DialogFooter>
                <Button variant="outline" onClick={close}>
                  取消
                </Button>
                <Button disabled={sensitive.some((step) => !secrets[step.id])} onClick={() => void replay()}>
                  确认回放
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>{modal === 'clear' ? '清空录制步骤？' : '开始新的录制？'}</DialogTitle>
                <DialogDescription>
                  当前 {steps.length} 个步骤将被清除。若还需要这些内容，请先下载脚本或节点 JSON。
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={close}>
                  保留步骤
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    if (modal === 'new') void start()
                    else {
                      setDraft(blank(draft.url))
                      setError('')
                      setModal(null)
                    }
                  }}
                >
                  {modal === 'clear' ? '确认清空' : '开始新录制'}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
