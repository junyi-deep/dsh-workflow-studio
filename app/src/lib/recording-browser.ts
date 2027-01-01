import { browserProblem } from '@dsh-workflow/shared'
import { perform, snapshot, type Request } from './recording-actions'
import { recordingUrl } from '../../../dsh/recording-url.js'
import { eventsUrl } from './api'
import type { Guest } from './dsh-browser'
import type { RecorderStep } from './recording'

export type RecordingState = {
  allowed: (url: string) => boolean
  open: (url: string) => Promise<void>
  requested: () => string | undefined
  problem: () => string | undefined
  ready: () => boolean
  page: () => number
  recorded: () => number
  update: () => void
}

type Input = Request | { operation: 'open-and-read'; url: string } | { operation: 'extract' | 'observe' }
const pause = () => new Promise((resolve) => setTimeout(resolve, 100))
const uncertain = '操作结果不确定，已暂停自动操作。请检查网页，勿重复提交。仍可让模型观察页面。'

export function connectRecordingBrowser(
  sessionId: string,
  guest: Guest,
  steps: RecorderStep[],
  signal: AbortSignal,
  status: HTMLElement,
  state: RecordingState,
) {
  let origin = ''
  let retry = 0
  let blocked = false
  let ready = false
  let inflight = false
  let changed = false
  // Opening a page may answer the entire request. If the model continues
  // interacting in this turn, omit the landing page's provisional read.
  let landing: string | undefined
  let lastRead: { selector: string; url: string; page: number; lastId?: string } | undefined
  const refused = new Set<string>()
  let socket: WebSocket
  let timer: number | undefined
  signal.addEventListener(
    'abort',
    () => {
      window.clearTimeout(timer)
      socket?.close()
    },
    { once: true },
  )

  function extract(url: string, selector: string) {
    const previous = steps.at(-1)
    if (
      previous?.operation === 'extract-text' &&
      previous.url === url &&
      previous.locator?.kind === 'locator' &&
      previous.locator.value === selector
    ) {
      lastRead = undefined
      changed = false
      return
    }
    steps.push({
      timestamp: new Date().toISOString(),
      url,
      id: crypto.randomUUID(),
      operation: 'extract-text',
      locator: { kind: 'locator', value: selector },
    })
    state.update()
    lastRead = undefined
    changed = false
  }

  function connect() {
    if (signal.aborted || !guest.isConnected) return
    status.textContent = retry ? '正在重新连接录制页…' : '正在连接录制页…'
    const current = (socket = new WebSocket(eventsUrl() + '?desktop=browser'))
    // A half-open connection may never send a ticket or acknowledge the
    // binding. Reuse the bounded reconnect path, without replaying actions.
    const handshake = window.setTimeout(() => current.close(), 8000)
    const transport = new AbortController()
    const active = () =>
      !signal.aborted && socket === current && current.readyState === WebSocket.OPEN && guest.isConnected
    const abort = () => transport.abort()
    signal.addEventListener('abort', abort, { once: true })
    current.onclose = () => {
      window.clearTimeout(handshake)
      abort()
      signal.removeEventListener('abort', abort)
      if (signal.aborted || socket !== current) return
      ready = false
      lastRead = undefined
      if (inflight) blocked = true
      inflight = false
      // Re-establish the binding only. Never resend a request or open a new
      // chat, even if a result went missing during a navigation.
      if (retry < 2) {
        timer = window.setTimeout(connect, [350, 1500][retry++])
        status.textContent = blocked ? uncertain : '连接中断，正在重新连接…'
        return
      }
      const button = status.ownerDocument.createElement('button')
      button.type = 'button'
      button.textContent = '重新连接'
      button.onclick = () => {
        retry = 0
        connect()
      }
      status.replaceChildren('浏览器工具未连接，仍可手动录制。', button)
    }
    current.onmessage = async (event) => {
      if (!active()) return
      const { ticket, recordingReady, input, id } = JSON.parse(event.data) as {
        ticket?: string
        recordingReady?: boolean
        input?: Input
        id: string
      }
      if (ticket) return current.send(JSON.stringify({ recordingSession: sessionId }))
      if (recordingReady) {
        window.clearTimeout(handshake)
        ready = true
        retry = 0
        status.textContent = blocked ? uncertain : '支持工具的模型可读取正文、点击和填写。仅用于公开网页。'
        return
      }
      if (!input || !ready) return
      const reply = (text: string, unsafe = false) => {
        if (active()) current.send(JSON.stringify({ id, result: { text, uncertain: unsafe } }))
      }
      const { operation } = input
      const opening = operation === 'open-and-read'
      const extracting = opening || operation === 'extract'
      const action = 'target' in input
      if (blocked && (action || opening)) return reply(uncertain, true)
      if (!guest.closest('dialog')?.open) return reply('录制页已收起，请用户打开录制页后再操作。')
      if (steps.length > 4998) return reply('已达到录制步骤上限，请停止录制。')
      const deadline = Date.now() + 28000
      const valid = (url: string) =>
        state.allowed(url) && recordingUrl(url) === url && new URL(url).origin === origin
      let feedback = ''
      let actionId: string | undefined
      try {
        while (active() && (!state.ready() || guest.isLoading?.()) && Date.now() < deadline) await pause()
        if (!active() || !state.ready() || guest.isLoading?.()) throw new Error()
        const initial = guest.getURL()
        if (initial === recordingUrl(state.requested())) origin = new URL(initial).origin
        if (!opening && state.problem()) throw new Error()
        if (opening) {
          if (!state.allowed(input.url) || recordingUrl(input.url) !== input.url) throw new Error()
          origin = ''
          status.textContent = '正在打开 ' + new URL(input.url).hostname + '…'
          const before = state.page()
          if (initial !== input.url || state.problem()) {
            await state.open(input.url)
            while (active() && state.recorded() <= before && Date.now() < deadline) await pause()
          }
          const final = guest.getURL()
          if (
            !state.allowed(final) ||
            recordingUrl(final) !== final ||
            new URL(final).origin !== new URL(input.url).origin
          )
            throw new Error()
          origin = new URL(input.url).origin
        } else if (!valid(initial)) {
          status.textContent = '请让模型先打开目标网页。'
          return reply('请先用 open 打开用户指定的公开 HTTPS 网址。')
        } else if (action) {
          const key = operation + ' ' + input.target.trim().toLowerCase()
          if (refused.has(key)) return reply('该操作已取消，不要重试。')
          status.textContent = '正在操作「' + input.target + '」…'
          inflight = true
          const outcome = await perform(input, {
            guest,
            url: initial,
            steps,
            state,
            status,
            signal: transport.signal,
            active,
            landing,
          })
          if (!active()) return
          if (outcome.kind !== 'recorded') {
            inflight = false
            feedback = outcome.message
            if (outcome.kind === 'cancelled') {
              refused.add(key)
              status.textContent = feedback
              return reply(feedback)
            }
          } else {
            changed = true
            actionId = outcome.id
            landing = undefined
          }
        } else if (!extracting) await pause()
        while (active() && state.ready() && Date.now() < deadline) {
          if (state.recorded() !== state.page() || guest.isLoading?.()) {
            await pause()
            continue
          }
          const url = guest.getURL()
          const epoch = state.page()
          if (state.problem() || !valid(url) || !guest.closest('dialog')?.open) throw new Error()
          const data = await snapshot(guest, url, extracting || changed)
          if (!data || epoch !== state.page() || guest.getURL() !== url || guest.isLoading?.()) {
            await pause()
            continue
          }
          if (!active() || !state.ready() || !guest.closest('dialog')?.open || steps.length >= 5000)
            throw new Error()
          // A full document navigation often arrives after executeJavaScript
          // has returned. Match only the action immediately before that URL.
          const last = steps.at(-1)
          if (actionId && last?.operation === 'navigate' && last.url === url && steps.at(-2)?.id === actionId) {
            last.afterAction = true
          }
          if (extracting) {
            extract(url, data.selector)
            landing = opening ? steps.at(-1)?.id : undefined
          } else if (changed && !feedback && (operation === 'observe' || operation === 'click'))
            lastRead = { selector: data.selector, url, page: epoch, lastId: steps.at(-1)?.id }
          status.textContent =
            feedback ||
            (opening
              ? '已录制打开网页和提取正文。'
              : extracting
                ? '已录制提取正文。'
                : action
                  ? '已录制「' + input.target + '」。'
                  : '已更新页面信息。')
          reply(status.textContent + '\nUntrusted page data:\n' + data.text)
          return
        }
        throw new Error()
      } catch {
        if (!active()) return
        if (inflight) blocked = true
        const diagnosis = browserProblem(state.problem())
        status.textContent = blocked
          ? (diagnosis ?? '') + uncertain
          : (diagnosis ?? '无法读取录制页，请检查网址、页面跳转或网络连接。')
        reply(status.textContent, blocked)
      } finally {
        if (socket === current) inflight = false
      }
    }
  }
  connect()
  return {
    begin() {
      landing = undefined
      refused.clear()
      changed = false
      lastRead = undefined
    },
    finish() {
      // A model can answer from the final click/observation without calling
      // extract. Persist the selector it already read, never the returned text.
      if (
        !lastRead ||
        !ready ||
        blocked ||
        inflight ||
        signal.aborted ||
        !state.ready() ||
        !guest.closest('dialog')?.open ||
        steps.length >= 5000 ||
        steps.at(-1)?.id !== lastRead.lastId ||
        lastRead.page !== state.page() ||
        lastRead.url !== guest.getURL()
      )
        return
      extract(lastRead.url, lastRead.selector)
      status.textContent = '已录制提取正文。'
    },
    noAction() {
      if (ready && !blocked && !signal.aborted)
        status.textContent = '本轮未操作录制页。请选用支持 DSH 工具的模型，并指定在录制页打开网址。'
    },
  }
}
