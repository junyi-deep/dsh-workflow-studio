import { ChoiceSelect } from '@/components/choice-select'
import { withDesktopBrowser } from '@/lib/dsh-execution'
import { desktopBrowser, startDesktopRecording, type DesktopRecording } from '@/lib/dsh-browser'
import { recordingInputPaths } from '@dsh-workflow/shared'
import { HelpTip } from '@/components/context-help'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Circle,
  CircleStop,
  Code2,
  CopyPlus,
  Download,
  FilePlus2,
  GitBranch,
  Globe2,
  Play,
  RefreshCw,
  Sparkles,
  Save,
  Trash2,
} from 'lucide-react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { ActionButton } from '@/components/action-button'
import { ErrorState, PageLoading } from '@/components/page-state'
import { RecordingInsert } from '@/components/recording-insert'
import { SkillExportButton } from '@/components/skill-export'
import { ManagedSkillsButton } from '@/components/managed-skills'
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
import { api, ApiError, downloadText, jsonBody, post } from '@/lib/api'
import {
  emptyList,
  makeStep,
  needsSecret,
  operationTitle,
  protectStep,
  reconcile,
  stepError,
  validAddress,
  type BrowserScript,
  type ScriptSummary,
  type Generated,
  type Operation,
  type RecorderStep,
  type Recording,
  type StepList,
} from '@/lib/recording'
import { RecordingAssistant, type RecordingPlan } from './RecordingAssistant'
import { RecordingCanvas } from './RecordingCanvas'
import { RecordingInspector } from './RecordingInspector'
import './recorder.css'

type Status = { available: boolean; reason: string | null; backend: string; sessions: number }
type Replay = { replayId: string; status: string; stepsExecuted: number }

function replayValue(values: Record<string, string>, name: string) {
  return Object.hasOwn(values, name) ? values[name] : ''
}

function buildReplayInput(names: string[], values: Record<string, string>) {
  const data: Record<string, unknown> = Object.create(null)
  for (const path of names) {
    let obj = data
    const parts = path.split('.')
    const key = parts.pop()!
    for (const name of parts) obj = (obj[name] ??= Object.create(null)) as Record<string, unknown>
    obj[key] = replayValue(values, path)
  }
  return data
}
type Source =
  | { sessionId: string; desktop?: undefined; initialUrl?: string | null }
  | { desktop: DesktopRecording; sessionId?: undefined; initialUrl?: string }
type Capture = Source & { replacing?: string; polling: AbortController }
type Draft = { list: StepList; url: string; name: string; startedAt: string; dirty: boolean }
type Modal = 'replace' | 'replay' | 'insert' | 'clear' | 'new' | 'switch' | 'source' | null
const endpoint = '/browser/recorder/'
const library = '/browser/scripts'
const message = (cause: unknown) => (cause instanceof Error ? cause.message : '请求失败，请稍后重试')
const blank = (url = '', name = '未命名脚本'): Draft => ({
  url,
  name,
  startedAt: new Date().toISOString(),
  list: emptyList(),
  dirty: false,
})
function fromScript(script: BrowserScript): Draft {
  const { recording } = script
  const steps = recording.steps.map(protectStep)
  if (recording.initialUrl && !(steps[0]?.operation === 'navigate' && steps[0].url === recording.initialUrl))
    steps.unshift({ ...makeStep('navigate'), url: recording.initialUrl })
  return {
    ...blank(recording.initialUrl, script.name),
    startedAt: recording.startedAt,
    list: { ...emptyList(), steps },
  }
}

// Keep each recorder route's unsaved edits in this tab only. Replay secrets
// and CDP connection details live outside Draft and never enter this map.
const drafts = new Map<string, { draft: Draft; baseVersion?: number }>()
async function release(source: Source, onCleanupWarning?: () => void) {
  if (source.desktop) return source.desktop.stop()
  const { recording, cleanupWarning } = await api<{ recording: Recording; cleanupWarning?: boolean }>(
    endpoint + 'stop',
    {
      method: 'POST',
      keepalive: true,
      ...jsonBody({ sessionId: source.sessionId }),
    },
  )
  if (cleanupWarning) onCleanupWarning?.()
  return recording.steps
}
export default function BrowserRecorder() {
  const [params] = useSearchParams()
  return <LoadScript key={params.toString()} params={params} />
}
function LoadScript({ params }: { params: URLSearchParams }) {
  const id = params.get('scriptId')
  const key = params.toString()
  const saved = useApiData<BrowserScript | null>(() => {
    if (!id) return Promise.resolve(null)
    // A URL without a version must not silently rebase a draft on a newer revision.
    const version = params.get('version') || drafts.get(key)?.baseVersion
    return api(library + '/' + encodeURIComponent(id) + (version ? '?version=' + encodeURIComponent(version) : ''))
  }, [id, key])
  if (id && saved.loading) return <PageLoading />
  if (saved.error) return <ErrorState message={saved.error.message} retry={() => void saved.refresh()} />
  return <Recorder params={params} script={saved.data} />
}

function Recorder({ params, script }: { params: URLSearchParams; script: BrowserScript | null }) {
  const navigate = useNavigate()
  const scripts = useApiData<ScriptSummary[]>(() => api(library))
  const key = params.toString()
  const back = params.get('returnTo') ?? ''
  const nodeId = params.get('nodeId') ?? ''
  const fromDesigner = /^\/designer\/[\w-]+(?:\?[^#]*)?$/.test(back) && !!nodeId
  const [destination, setDestination] = useState('')
  const location = useLocation()
  // Start new desktop recordings in the built-in browser. An imported
  // or previously saved script must opt in to the shared desktop partition.
  const [mode, setMode] = useState(() =>
    (location.state?.builtin ?? !script) && desktopBrowser() ? 'builtin' : 'local',
  )
  const [withChat, setWithChat] = useState(false)
  const cdp = mode === 'cdp'
  const builtin = mode === 'builtin'
  const supported = !!desktopBrowser()
  const [cdpEndpoint, setCdpEndpoint] = useState('http://127.0.0.1:9222')
  const [cdpFailed, setCdpFailed] = useState(false)
  const [selected, select] = useState('')
  const [draft, setDraft] = useState<Draft>(
    () => drafts.get(key)?.draft ?? (script ? fromScript(script) : blank()),
  )
  const {
    data: status,
    loading,
    error: statusError,
    refresh,
  } = useApiData<Status>(() => api('/dsh/browser/status'))

  const [assistant, showAssistant] = useState(false)
  const [plan, setPlan] = useState<RecordingPlan>()
  const [undoPlan, setUndoPlan] = useState<{ before: Draft; after: Draft }>()
  const [replayFailure, setReplayFailure] = useState<{ source: Recording; index: number }>()
  function closeAssistant() {
    setPlan(undefined)
    showAssistant(false)
    select('')
  }
  function applyPlan(proposed: Recording) {
    const next = {
      ...draft,
      name: proposed.name,
      url: proposed.initialUrl ?? '',
      list: { ...emptyList(), steps: proposed.steps.map(protectStep) },
      dirty: true,
    }
    setUndoPlan({ before: draft, after: next })
    setDraft(next)
    setPlan(undefined)
    setError('')
    setSecrets({})
    select('')
    toast.success('已应用到录制草稿，可先回放验证')
  }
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
  const [parameters, setParameters] = useState<Record<string, string>>({})
  const [replayed, setReplayed] = useState<{ source: Recording; result: Replay } | null>(null)
  const [tab, setTab] = useState<'script' | 'commands'>('script')
  const session = useRef<Capture | null>(null)
  const mounted = useRef(false)
  const { steps } = draft.list
  const replacing = capture?.replacing
  const recording = useMemo<Recording>(
    () => ({
      version: '1.0',
      name: draft.name.trim(),
      startedAt: draft.startedAt,
      initialUrl: steps[0]?.operation === 'navigate' ? steps[0].url : undefined,
      steps,
    }),
    [draft.name, draft.startedAt, steps],
  )
  const result = generated?.source === recording ? generated.result : null
  const sensitive = result?.steps.filter(needsSecret) ?? []
  const inputPaths = useMemo(() => recordingInputPaths(result?.commands ?? []), [result])
  const replayResult = replayed?.source === recording ? replayed.result : null
  const warning =
    error ||
    pollError ||
    generationError ||
    scripts.error?.message ||
    statusError?.message ||
    (status && !status.available && !builtin ? status.reason : '')
  const runnable =
    !plan && !!result && !!steps.length && !capture && !busy && (builtin ? supported : status?.available)

  useEffect(() => {
    if (draft.dirty) drafts.set(key, { draft, baseVersion: script?.version })
  }, [key, draft, script?.version])
  useEffect(() => {
    mounted.current = true
    function closeSession() {
      const current = session.current
      session.current = null
      current?.polling.abort()
      if (current) void release(current).catch(() => {})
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
    const {
      sessionId,
      desktop,
      replacing,
      polling: { signal },
    } = capture
    let active = true
    let timer: number
    async function poll() {
      if (!active || signal.aborted || session.current !== capture) return
      try {
        const next = desktop
          ? desktop.steps.slice()
          : await api<RecorderStep[]>(endpoint + 'steps?sessionId=' + encodeURIComponent(sessionId), {
              signal,
            })
        if (!active || signal.aborted || session.current !== capture) return
        setPollError('')
        if (replacing) setCandidates(next.map(protectStep))
        else
          setDraft((old) => {
            const list = reconcile(old.list, next)
            return list === old.list ? old : { ...old, list, dirty: true }
          })
      } catch (cause) {
        if (active && !signal.aborted) setPollError('读取最新步骤失败，已保留编辑内容。' + message(cause))
      } finally {
        if (active && !signal.aborted) timer = window.setTimeout(() => void poll(), 900)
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
    const invalid = recording.steps.findIndex((step) => stepError(step))
    if (invalid >= 0) {
      setGenerationError('第 ' + (invalid + 1) + ' 步 · ' + stepError(recording.steps[invalid]))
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
  async function start(step?: RecorderStep, chat = false) {
    const url = (step?.url || (recording.initialUrl && step && recording.initialUrl) || draft.url).trim()
    setError('')
    setPollError('')
    setBusy(chat ? 'start-chat' : 'start')
    setCdpFailed(false)
    setModal(null)
    try {
      if (url && !validAddress(url)) throw new Error('请填写有效的 HTTP 或 HTTPS 网址，或者留空。')
      if (url.includes('{{'))
        throw new Error('开始录制请填写实际网址或留空。参数化网址可通过「回放」提供本次输入。')
      if (cdp && !cdpEndpoint.trim()) throw new Error('请填写本机 CDP 调试地址。')
      let info: Source
      if (builtin) {
        const desktop = await startDesktopRecording(url, () => void stop(), !!step, chat && !step)
        info = { desktop, initialUrl: desktop.initialUrl }
      } else
        info = await post<{ sessionId: string; initialUrl?: string | null }>(endpoint + 'start', {
          ...(url ? { url } : {}),
          ...(cdp ? { cdpEndpoint: cdpEndpoint.trim() } : {}),
        })
      if (!mounted.current) {
        await release(info)
        return
      }
      const next = { ...info, replacing: step?.id, polling: new AbortController() }
      session.current = next
      if (!step) {
        select('')
        setDraft({ ...blank(url ? (info.initialUrl ?? url) : '', draft.name), dirty: true })
      } else {
        setCandidateId('')
        setCandidates([])
        setModal('replace')
      }
      setCapture(next)
      await refresh(true)
    } catch (cause) {
      setCdpFailed(cause instanceof ApiError && cause.code === 'CDP_UNAVAILABLE')
      setError(message(cause))
    } finally {
      setBusy('')
    }
  }
  async function stop(replace = false) {
    const current = session.current
    if (!current) return
    // Stop polls before the backend drops the session. Chromium can take
    // longer than one polling interval to close its context.
    current.polling.abort()
    session.current = null
    setBusy('stop')
    setError('')
    try {
      const final = await release(current, () => {
        setError('已保留全部录制步骤。浏览器未正常关闭，请检查是否仍有窗口打开。')
      }).catch((error) => {
        if (error instanceof ApiError && error.code === 'BROWSER_SESSION_NOT_FOUND') {
          setCapture(null)
          setPollError('')
          setModal(null)
          throw new Error('录制会话已关闭，已保留上次同步的步骤。请检查最后几步后保存。')
        }
        if (mounted.current) {
          session.current = { ...current, polling: new AbortController() }
          setCapture(session.current)
        }
        throw error
      })
      setCapture(null)
      setPollError('')
      setModal(null)
      if (!current.replacing) {
        setDraft((old) => ({ ...old, list: reconcile(old.list, final), dirty: true }))
      } else if (replace) {
        const step = final.find((item) => item.id === candidateId)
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
    setReplayFailure(undefined)
    setModal(null)
    try {
      const replay = await withDesktopBrowser(builtin, 'DSH 内置浏览器 · 回放', (desktopTicket) =>
        post<Replay>(endpoint + 'replay', {
          desktopTicket,
          steps: result.recording,
          input: { values: secrets, scriptInput: buildReplayInput(inputPaths, parameters) },
        }),
      )
      setReplayed({ source: recording, result: replay })
      toast.success('已回放 ' + replay.stepsExecuted + ' 个步骤')
    } catch (cause) {
      setError(message(cause))
      const match = message(cause).match(/回放在第 (\d+) 步/)
      if (match) {
        const index = Number(match[1])
        setReplayFailure({ source: recording, index })
        select(steps[index - 1]?.id ?? '')
      }
    } finally {
      setSecrets({})
      setParameters({})
      await refresh(true)
      setBusy('')
    }
  }
  function download() {
    if (!result) return
    if (tab === 'script') downloadText('dsh-recording.mjs', result.script, 'text/javascript')
    else downloadText('dsh-browser-steps.json', JSON.stringify(result.commands, null, 2))
  }
  function close() {
    if (busy) return
    if (modal === 'replace') void stop(false)
    else {
      setModal(null)
      setSecrets({})
      setParameters({})
    }
  }
  const selectedIndex = steps.findIndex((s) => s.id === selected)
  const current = steps[selectedIndex]
  const locked = !!capture || !!busy || !!plan
  const canRecord = builtin ? supported : !!status?.available || (cdp && !!status)
  const ready = !!result && !!draft.name.trim() && !!steps.length && !locked
  const saveLabel = fromDesigner ? '保存并返回画布' : '保存脚本'
  const latest = scripts.data?.find((s) => s.id === script?.id)
  const oldVersion = !!script && !!latest && latest.version !== script.version
  function locationFor(id?: string, version?: number) {
    const next = new URLSearchParams(params)
    if (id) next.set('scriptId', id)
    else next.delete('scriptId')
    if (version) next.set('version', String(version))
    else next.delete('version')
    return '/recorder' + (next.size ? '?' + next.toString() : '')
  }
  function leave(location: string) {
    drafts.delete(key)
    if (
      location === window.location.pathname + window.location.search ||
      location === '/recorder' + (key ? '?' + key : '')
    ) {
      setDraft(blank())
      setError('')
      select('')
      setModal(null)
      return
    }
    navigate(location, { replace: true })
  }
  function open(location: string) {
    if (locked) return
    if (!draft.dirty) return leave(location)
    setDestination(location)
    setModal('switch')
  }
  async function save(copy = false) {
    if (locked) return
    setBusy('save')
    setError('')
    try {
      let saved = script
      if (!saved || copy || draft.dirty) {
        if (!ready || !result) throw new Error('请先填写名称并检查操作。')
        const source = copy
          ? { ...result.recording, name: result.recording.name.slice(0, 157) + ' 副本' }
          : result.recording
        saved =
          script && !copy
            ? await post<BrowserScript>(
                library + '/' + script.id,
                { recording: source, expectedVersion: script.version },
                'PATCH',
              )
            : await post<BrowserScript>(library, { recording: source })
        toast.success('已保存「' + saved.name + '」v' + saved.version)
      }
      if (!mounted.current) return
      drafts.delete(key)
      if (fromDesigner) {
        navigate(back, {
          replace: true,
          state: { browserScript: { scriptId: saved.id, scriptVersion: saved.version, nodeId } },
        })
      } else {
        navigate(locationFor(saved.id, saved.version), { replace: true, state: { builtin } })
      }
    } catch (cause) {
      setError(message(cause))
    } finally {
      setBusy('')
    }
  }
  function add(index: number, operation: Operation) {
    const step = makeStep(operation)
    if (operation === 'navigate' && index === 0) step.url = draft.url
    insert(index, step)
  }
  function insert(index: number, step: RecorderStep) {
    edit(step.id, (items) => [...items.slice(0, index), step, ...items.slice(index)])
    select(step.id)
    setError('')
  }
  function remove(id: string) {
    edit(id, (items) => items.filter((step) => step.id !== id))
    select('')
  }
  return (
    <div className="graph-workspace recorder">
      <h1 className="sr-only">浏览器录制</h1>
      <header className="graph-bar">
        <div className="graph-document">
          {fromDesigner && (
            <ActionButton
              label="返回画布"
              tooltip="返回原工作流，不更新脚本引用"
              size="icon-sm"
              variant="ghost"
              disabled={locked}
              onClick={() => open(back)}
            >
              <ArrowLeft aria-hidden />
            </ActionButton>
          )}
          <ChoiceSelect
            aria-label="脚本库"
            className="rec-library"
            data-tip={
              script ? '打开其他脚本 · 当前「' + script.name + '」v' + script.version : '打开已保存的浏览器脚本'
            }
            disabled={locked}
            value={script?.id ?? ''}
            onValueChange={(nextValue) => {
              const id = nextValue
              open(locationFor(id, scripts.data?.find((item) => item.id === id)?.version))
            }}
          >
            <option value="">新建脚本</option>
            {script && !latest && (
              <option value={script.id}>
                {script.name} · v{script.version}
              </option>
            )}
            {scripts.data?.map((item) => (
              <option key={item.id} value={item.id}>
                {item.id === script?.id ? script.name : item.name} · v
                {item.id === script?.id ? script.version : item.version}
              </option>
            ))}
          </ChoiceSelect>
          <ActionButton
            label="新建脚本"
            tooltip="开始编辑一份空白脚本"
            size="icon-sm"
            variant="ghost"
            disabled={locked}
            onClick={() => open(locationFor())}
          >
            <FilePlus2 aria-hidden />
          </ActionButton>
          <Input
            aria-label="脚本名称"
            maxLength={160}
            className="graph-name"
            value={draft.name}
            disabled={!!busy || !!plan}
            placeholder="输入脚本名称"
            onChange={(e) => {
              const name = e.target.value
              setDraft((old) => ({ ...old, name, dirty: true }))
            }}
          />
          <span className="graph-save-state">
            {script ? 'v' + script.version : ''} {draft.dirty ? '未保存' : script ? '已保存' : ''}
          </span>
        </div>
        <div className="graph-actions">
          {builtin ? (
            <ActionButton
              size="sm"
              variant="ghost"
              label={capture ? '打开录制会话' : 'DSH 会话录制'}
              disabled={!!busy || !!plan || !supported}
              loading={busy === 'start-chat'}
              tooltip={capture ? '返回录制页并展开 DSH 会话' : '同时打开录制页和 DSH 会话'}
              onClick={() => {
                if (capture?.desktop) return capture.desktop.openChat()
                if (!steps.length) return void start(undefined, true)
                setWithChat(true)
                setModal('new')
              }}
            >
              <Sparkles />
              <span className="graph-word">{capture ? '打开会话' : '会话录制'}</span>
            </ActionButton>
          ) : (
            <ActionButton
              size="sm"
              variant={assistant ? 'secondary' : 'ghost'}
              label="AI 录制助手"
              aria-pressed={assistant}
              tooltip="用自然语言生成操作，探索页面或修复回放步骤"
              onClick={() => (assistant ? closeAssistant() : showAssistant(true))}
            >
              <Sparkles />
              <span className="graph-word">AI 助手</span>
            </ActionButton>
          )}
          <ActionButton
            label="预览与下载"
            tooltip="查看并下载 Playwright 脚本或步骤 JSON"
            variant="ghost"
            size="sm"
            disabled={!result || !!busy || !!plan}
            onClick={() => setModal('source')}
          >
            <Code2 aria-hidden />
            <span className="graph-word">预览与下载</span>
          </ActionButton>
          <SkillExportButton
            source={{ recording: result?.recording ?? recording }}
            blocked={
              plan
                ? '请先应用或放弃 AI 预览'
                : capture
                  ? '请先停止录制'
                  : !steps.length
                    ? '请先录制或添加操作'
                    : !ready
                      ? generationError || '请填写脚本名称，等待脚本生成完成'
                      : undefined
            }
          />
          <ManagedSkillsButton
            initial={script ? [{ kind: 'browser', id: script.id, version: script.version }] : []}
            blocked={
              plan
                ? '请先应用或放弃 AI 预览'
                : capture
                  ? '请先停止录制'
                  : oldVersion
                    ? '请先切换到脚本的最新版本'
                    : !script || draft.dirty
                      ? '请先保存脚本，再安装为 Skill'
                      : undefined
            }
          />
          <ActionButton
            label={builtin ? '在 DSH 内置浏览器回放' : '在独立浏览器回放'}
            tooltip={
              recording.initialUrl
                ? builtin
                  ? '使用录制时的 DSH 登录状态回放'
                  : '在独立浏览器中回放当前步骤'
                : '回放需要先添加「打开网页」步骤'
            }
            variant="ghost"
            size="sm"
            disabled={!runnable || !recording.initialUrl}
            loading={busy === 'replay'}
            onClick={() => setModal('replay')}
          >
            <Play aria-hidden />
            <span>回放</span>
          </ActionButton>
          {!fromDesigner && (
            <ActionButton
              label="插入现有工作流"
              tooltip={
                !script || draft.dirty ? '请先保存脚本，再选择插入位置' : '将当前脚本版本插入一条工作流连线'
              }
              variant="ghost"
              size="sm"
              disabled={!script || draft.dirty || locked}
              onClick={() => setModal('insert')}
            >
              <GitBranch aria-hidden />
              <span>插入工作流</span>
            </ActionButton>
          )}
          {script && (
            <ActionButton
              label="另存为副本"
              tooltip="创建独立脚本，原版本不变"
              variant="ghost"
              size="icon-sm"
              disabled={!ready}
              onClick={() => void save(true)}
            >
              <CopyPlus aria-hidden />
            </ActionButton>
          )}
          <ActionButton
            label={saveLabel}
            tooltip={
              oldVersion && draft.dirty
                ? '此脚本已有更新，请另存为副本或打开最新版本'
                : fromDesigner
                  ? '保存当前脚本，并更新画布中该节点的引用'
                  : '保存一个可在多个工作流中复用的版本'
            }
            size="sm"
            loading={busy === 'save'}
            disabled={!ready || (oldVersion && draft.dirty) || (!fromDesigner && !draft.dirty && !!script)}
            onClick={() => void save()}
          >
            <Save aria-hidden />
            <span>{saveLabel}</span>
          </ActionButton>
        </div>
      </header>
      <section className="rec-controls" aria-label="录制控制">
        <ChoiceSelect
          aria-label="录制方式"
          data-tip={
            supported ? '选择 DSH 内置浏览器、独立浏览器或本机 CDP' : '选择独立浏览器或连接本地 Chromium 调试端口'
          }
          value={mode}
          disabled={locked}
          onValueChange={(nextValue) => {
            setMode(nextValue)
            if (nextValue === 'builtin') showAssistant(false)
            setError('')
            setCdpFailed(false)
          }}
        >
          <option value="local">独立浏览器</option>
          {supported && <option value="builtin">DSH 内置浏览器</option>}
          <option value="cdp">连接 CDP</option>
        </ChoiceSelect>
        {cdp && (
          <Input
            aria-label="CDP 地址"
            className="rec-cdp"
            type="url"
            disabled={locked}
            placeholder="http://127.0.0.1:9222"
            autoComplete="off"
            value={cdpEndpoint}
            onChange={(e) => setCdpEndpoint(e.target.value)}
          />
        )}
        <label className="rec-url">
          <Globe2 aria-hidden />
          <Input
            aria-label="起始 URL"
            type="url"
            autoComplete="off"
            placeholder={cdp ? '起始 URL 可选，留空使用当前标签页' : '起始 URL 可选，留空打开空白页'}
            value={draft.url}
            disabled={!!busy || !!plan}
            data-tip={
              capture ? '设置下次录制的起始网址，点击「打开网页」节点可修改当前步骤' : '设置录制起始网址，可以留空'
            }
            onChange={(e) => {
              const url = e.target.value
              setDraft((old) => ({ ...old, url }))
            }}
          />
        </label>
        {capture?.desktop && (
          <Button variant="outline" size="sm" disabled={!!busy} onClick={capture.desktop.show}>
            查看浏览器
          </Button>
        )}
        {!capture ? (
          <ActionButton
            label="开始录制"
            size="sm"
            tooltip={
              builtin
                ? '在 DSH 内置浏览器中新开专用录制页，无需调试端口'
                : cdp
                  ? '连接本地 CDP 并采集当前页面操作'
                  : '打开独立浏览器并采集网页操作'
            }
            disabled={locked || !canRecord}
            loading={busy === 'start'}
            onClick={() => {
              if (!steps.length) return void start()
              setWithChat(false)
              setModal('new')
            }}
          >
            <Circle className="rec-dot" aria-hidden />
            开始录制
          </ActionButton>
        ) : (
          <ActionButton
            label="停止录制"
            size="sm"
            tooltip={cdp ? '结束采集，保留外部浏览器和页面' : '结束采集并释放本次临时浏览器'}
            variant="destructive"
            disabled={!!busy}
            loading={busy === 'stop'}
            onClick={() => void stop()}
          >
            <CircleStop aria-hidden />
            停止录制
          </ActionButton>
        )}
      </section>
      {warning && (
        <div role="alert" className="graph-notice">
          {warning}
          {cdp &&
            cdpFailed &&
            /Windows/i.test(navigator.userAgent) &&
            /^http:\/\/(127\.0\.0\.1|localhost):9222\/?$/i.test(cdpEndpoint.trim()) && (
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(
                      String.raw`Start-Process msedge.exe ('--remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --user-data-dir="' + $env:TEMP + '\dsh-cdp"')`,
                    )
                    toast.success('在 PowerShell 执行后重新连接。录制结束后请关闭调试窗口。')
                  } catch {
                    toast.error('无法复制命令，请参阅安装指南。')
                  }
                }}
              >
                复制 Edge 调试命令
              </Button>
            )}
          {replayFailure?.source === recording && !assistant && !builtin && (
            <ActionButton
              size="sm"
              variant="outline"
              label="分析回放失败"
              tooltip="在助手中检查失败步骤，生成修复草稿"
              onClick={() => showAssistant(true)}
            >
              <Sparkles />
              分析回放失败
            </ActionButton>
          )}
        </div>
      )}
      {oldVersion && (
        <div className="graph-notice">
          正在查看 v{script.version}，最新版本是 v{latest.version}。可以另存为副本。
          <Button
            variant="outline"
            size="sm"
            disabled={locked}
            onClick={() => open(locationFor(script.id, latest.version))}
          >
            打开最新版本
          </Button>
        </div>
      )}
      <div className="rec-body">
        <RecordingCanvas
          preview={!!plan}
          steps={plan?.recording.steps ?? steps}
          selected={selected}
          recording={!!capture && !plan}
          disabled={!!busy || !!plan}
          select={select}
          add={(i, o) => !plan && add(i, o)}
          move={(id, o) => !plan && move(id, o)}
          remove={(id) => !plan && remove(id)}
          replace={(next) => {
            if (locked) return
            setDraft((old) => ({
              ...old,
              dirty: true,
              list: { ...old.list, steps: next, edited: new Set(next.map((s) => s.id)) },
            }))
            setSecrets({})
            setError('')
          }}
        />
        {assistant && (
          <RecordingAssistant
            recording={recording}
            selected={selected}
            address={draft.url.trim()}
            sessionId={capture?.sessionId}
            disabled={!!busy || !!replacing}
            preview={plan}
            change={setPlan}
            close={closeAssistant}
            apply={applyPlan}
            failure={replayFailure?.source === recording ? replayFailure.index : undefined}
            undo={
              undoPlan?.after === draft && !capture
                ? () => {
                    setDraft(undoPlan.before)
                    setUndoPlan(undefined)
                    select('')
                    toast.success('已恢复原录制')
                  }
                : undefined
            }
          />
        )}
        {!assistant && current && (
          <RecordingInspector
            key={current.id}
            step={current}
            steps={steps}
            number={selectedIndex + 1}
            count={steps.length}
            busy={!!busy}
            canRecord={!capture && canRecord}
            close={() => select('')}
            update={(next) =>
              edit(current.id, (items) => items.map((step) => (step.id === current.id ? protectStep(next) : step)))
            }
            move={(offset) => move(current.id, offset)}
            remove={() => remove(current.id)}
            duplicate={() =>
              insert(selectedIndex + 1, {
                ...current,
                id: crypto.randomUUID(),
                timestamp: new Date().toISOString(),
              })
            }
            replace={() => void start(current)}
          />
        )}
      </div>
      <footer className="rec-footer">
        <span
          role="status"
          className="rec-state"
          data-live={!!capture}
          data-ok={builtin ? supported : !!status?.available}
        >
          {capture
            ? replacing
              ? '正在重录单步'
              : '正在录制'
            : loading
              ? '正在检查浏览器'
              : !status?.available && !builtin
                ? '浏览器不可用'
                : replayResult
                  ? '回放 ' + replayResult.status + ' · ' + replayResult.stepsExecuted + ' 步'
                  : steps.length
                    ? '可继续编辑'
                    : '等待录制'}
        </span>
        <ActionButton
          label="刷新录制器状态"
          tooltip={'重新检查服务 · ' + (status?.sessions ?? 0) + ' 个活动会话'}
          size="icon-sm"
          variant="ghost"
          loading={loading}
          onClick={() => void refresh()}
        >
          <RefreshCw aria-hidden />
        </ActionButton>
        <HelpTip
          label="录制与编辑说明"
          text={
            capture
              ? '在浏览器中操作，步骤会自动加入流程图。'
              : builtin
                ? '内置回放会复用录制时的登录状态。运行工作流时也可选择 DSH 内置浏览器。'
                : !steps.length && cdp
                  ? '只连接本机调试端口，停止录制后保留外部浏览器。'
                  : steps.length && !recording.initialUrl
                    ? '此脚本需要前序页面。独立回放请先加「打开网页」。'
                    : '选择连线插入操作，点击节点编辑，拖动节点排序。'
          }
        />
        <ActionButton
          label="清空录制步骤"
          tooltip="清空所有操作，保留开始和结束节点"
          variant="ghost"
          size="sm"
          className="ml-auto"
          disabled={!steps.length || locked}
          onClick={() => setModal('clear')}
        >
          <Trash2 aria-hidden />
          清空
        </ActionButton>
      </footer>
      {modal === 'insert' && script && (
        <RecordingInsert
          data={script}
          close={close}
          saved={(saved) => {
            drafts.delete(key)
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
        <DialogContent className={modal === 'source' ? 'sm:max-w-3xl' : 'sm:max-w-lg'}>
          {modal === 'source' && result ? (
            <>
              <DialogHeader>
                <DialogTitle>脚本预览</DialogTitle>
                <DialogDescription>
                  下载使用当前步骤，敏感内容将保留为占位符。
                  {inputPaths.length > 0 && '独立执行时通过 DSH_INPUT 环境变量提供 JSON 对象。'}
                </DialogDescription>
              </DialogHeader>
              <div className="flex gap-2">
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
                  步骤 JSON
                </Button>
              </div>
              <textarea
                className="rec-source pretty-scroll"
                aria-label={tab === 'script' ? '生成的 Playwright 脚本' : '生成的浏览器步骤'}
                readOnly
                spellCheck={false}
                value={tab === 'script' ? result.script : JSON.stringify(result.commands, null, 2)}
              />
              <DialogFooter>
                <ActionButton
                  label="下载生成结果"
                  tooltip={tab === 'script' ? '下载 Playwright 脚本' : '下载录制步骤 JSON'}
                  onClick={download}
                >
                  <Download aria-hidden />
                  下载生成结果
                </ActionButton>
              </DialogFooter>
            </>
          ) : modal === 'switch' ? (
            <>
              <DialogHeader>
                <DialogTitle>放弃未保存的修改？</DialogTitle>
                <DialogDescription>切换后当前脚本的修改将丢失。你可以先返回保存。</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={close}>
                  继续编辑
                </Button>
                <Button variant="destructive" onClick={() => leave(destination)}>
                  放弃修改
                </Button>
              </DialogFooter>
            </>
          ) : modal === 'replace' ? (
            <>
              <DialogHeader>
                <DialogTitle>重录单个步骤</DialogTitle>
                <DialogDescription>
                  在录制浏览器中操作，再选中需要的步骤。只替换原位置，其他操作会丢弃。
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
                      {operationTitle(step)} · {step.locator?.value ?? step.url}
                    </span>
                  </label>
                ))}
              </div>
              {error && <p role="alert">{error}</p>}
              <DialogFooter>
                {capture?.desktop && (
                  <Button variant="outline" disabled={!!busy} onClick={capture.desktop.show}>
                    查看浏览器
                  </Button>
                )}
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
                  {builtin && '将使用 DSH 内置浏览器，复用录制时的登录状态。'}
                  操作将作用于真实网页。请确认目标地址和操作内容。输入值只用于本次回放。
                </DialogDescription>
              </DialogHeader>
              <p className="break-all rounded-lg bg-muted p-3 text-sm">{recording.initialUrl}</p>
              {!!(inputPaths.length || sensitive.length) && (
                <div className="grid max-h-[48dvh] gap-3 overflow-y-auto px-1 py-1 pretty-scroll sm:grid-cols-2">
                  {!!inputPaths.length && (
                    <div className="col-span-full flex items-center gap-2 text-sm font-medium">
                      脚本参数
                      <HelpTip
                        label="回放参数说明"
                        text="同一参数只填一次。工作流运行时取自浏览器脚本节点的输入。密码等敏感信息请单独使用敏感输入。"
                      />
                    </div>
                  )}
                  {inputPaths.map((path) => (
                    <label
                      key={path}
                      className={inputPaths.length === 1 ? 'field col-span-full' : 'field min-w-0'}
                    >
                      <code className="break-all">input.{path}</code>
                      <Input
                        autoComplete="off"
                        value={replayValue(parameters, path)}
                        aria-label={'脚本参数 ' + path}
                        onChange={(e) => setParameters({ ...parameters, [path]: e.target.value })}
                      />
                    </label>
                  ))}
                  {!!sensitive.length && <h4 className="col-span-full text-sm font-medium">敏感输入</h4>}
                  {sensitive.map((step) => (
                    <label className="field col-span-full break-all" key={step.id}>
                      步骤 {steps.findIndex((s) => s.id === step.id) + 1} · {step.locator?.value}
                      <Input
                        type="password"
                        autoComplete="new-password"
                        value={replayValue(secrets, step.id)}
                        onChange={(e) => setSecrets({ ...secrets, [step.id]: e.target.value })}
                      />
                    </label>
                  ))}
                </div>
              )}
              <DialogFooter>
                <Button variant="outline" onClick={close}>
                  取消
                </Button>
                <Button
                  disabled={
                    sensitive.some((step) => !replayValue(secrets, step.id)) ||
                    inputPaths.some((path) => !replayValue(parameters, path))
                  }
                  onClick={() => void replay()}
                >
                  确认回放
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>{modal === 'clear' ? '清空录制步骤？' : '开始新的录制？'}</DialogTitle>
                <DialogDescription>
                  当前 {steps.length} 个步骤将被清除。若还需要这些内容，请先保存为脚本。
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={close}>
                  保留步骤
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    if (modal === 'new') void start(undefined, withChat)
                    else {
                      setDraft({ ...blank(draft.url, draft.name), dirty: true })
                      select('')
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
