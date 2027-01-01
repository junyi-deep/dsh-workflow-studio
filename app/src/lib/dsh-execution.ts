import { browserProblem } from '@dsh-workflow/shared'
import { guestActionSource } from '../../../dsh/guest-action.js'
import { visibleUrl } from '../../../dsh/recorder-script.js'
import { eventsUrl } from './api'
import {
  allowed,
  createGuest,
  createGuestPanel,
  desktopBrowser,
  acquireGuest,
  pageProblem,
  type Guest,
} from './dsh-browser'
import { actions, type Command, type Operation } from './recording'

type Instruction = Command & {
  sessionId: string
  pageId?: string
  timeoutMs: number
  options?: Record<string, unknown>
}
type Page = { guest: Guest; id: string; close: () => void }
type Group = { runId: string; id: string; pages: Page[] }
const delay = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))

function failure(code: string) {
  return Object.assign(new Error(browserProblem(code) ?? '内置浏览器操作未完成。'), { code })
}
async function act(guest: Guest, input: Instruction) {
  const { operation, locator, value, options, timeoutMs } = input
  const deadline = Date.now() + timeoutMs
  if (operation === 'wait' && !locator) {
    const milliseconds = Number(value ?? 0)
    if (!Number.isFinite(milliseconds) || milliseconds < 0 || milliseconds > timeoutMs)
      throw new Error('等待时间无效。')
    await delay(milliseconds)
    return { milliseconds }
  }
  if (!locator && !['extract-text', 'scroll', 'screenshot'].includes(operation))
    throw new Error('此操作需要元素定位器。')
  // Fixed DOM operations only. Do not pass workflow data, page IDs or the
  // socket ticket into the guest. Arguments are encoded as JSON data.
  const source = guestActionSource({ operation, locator, value, options })
  let processing = false
  while (guest.isConnected && Date.now() < deadline) {
    if (guest.isLoading()) {
      await delay(60)
      continue
    }
    const problem = pageProblem(guest)
    if (problem) throw failure(problem)
    if (!allowed(guest.getURL())) throw new Error('请先在内置浏览器打开 HTTP 或 HTTPS 网页。')
    if (operation === 'screenshot') {
      const image = await guest.capturePage()
      return { png: image.toDataURL().split(',')[1] }
    }
    const result = (await guest.executeJavaScript(source)) as Record<string, unknown>
    if (result?.ambiguous) throw failure('RECORDED_TARGET_AMBIGUOUS')
    if (result?.error) throw new Error('操作未完成，请检查定位器、目标类型和参数。')
    if (result?.pending) {
      processing = result.processing === true
      await delay(100)
      continue
    }
    if (operation === 'click' || operation === 'double-click') await delay(90)
    return result
  }
  throw failure(processing ? 'RECORDED_PENDING' : 'RECORDED_TARGET_TIMEOUT')
}

function executionWindow(socket: WebSocket, title: string) {
  const bridge = desktopBrowser()
  if (!bridge) throw new Error('请在 DSH 桌面工作台使用内置浏览器。')
  const doc = window.parent.document
  const panel = createGuestPanel(title)
  panel.classList.add('workflow-playback')
  panel.insertAdjacentHTML(
    'beforeend',
    '<form><strong></strong><output></output><button type="button">收起</button><button type="button" class="finish">断开浏览器</button></form>',
  )
  panel.querySelector('strong')!.textContent = title
  const status = panel.querySelector('output')!
  const [toggle, stop] = panel.querySelectorAll('button')
  toggle.onclick = () => {
    toggle.textContent = panel.classList.toggle('collapsed') ? '展开' : '收起'
  }
  stop.onclick = () => socket.close()
  const groups = new Map<string, Group>()
  let closed = false
  function release(runId?: string) {
    for (const [key, group] of groups)
      if (!runId || group.runId === runId) {
        groups.delete(key)
        for (const page of group.pages) page.close()
      }
  }
  const disconnect = () => socket.close()
  window.addEventListener('pagehide', disconnect)
  socket.addEventListener(
    'close',
    () => {
      closed = true
      window.removeEventListener('pagehide', disconnect)
      release()
      panel.remove()
    },
    { once: true },
  )
  async function open(group: Group) {
    const { lease, partition } = await acquireGuest(bridge!)
    if (closed || !Array.from(groups.values()).includes(group)) {
      await bridge!.release(lease)
      throw new Error('内置浏览器已关闭。')
    }
    const guest = createGuest(lease, partition)
    guest.setAttribute('aria-label', '执行网页')
    const off = bridge!.onOpenRequested(lease, (url) => {
      if (allowed(url)) void guest.loadURL(url).catch(() => {})
    })
    const page = {
      guest,
      id: crypto.randomUUID(),
      close: () => {
        guest.remove()
        off()
        void bridge!.release(lease).catch(() => {})
      },
    }
    group.pages.push(page)
    const ready = new Promise<void>((resolve) =>
      guest.addEventListener('dom-ready', () => resolve(), { once: true }),
    )
    if (!panel.isConnected) {
      doc.body.append(panel)
      panel.show()
    }
    panel.append(guest)
    await ready
    return page
  }
  async function execute(runId: string, input: Instruction) {
    const { operation, url, sessionId, pageId } = input
    const key = runId + '/' + sessionId
    let group = groups.get(key)
    if (!group) {
      group = { id: crypto.randomUUID(), runId, pages: [] }
      groups.set(key, group)
    }
    status.textContent =
      actions[operation as Operation] ??
      ({ open: '打开页面', 'close-page': '关闭页面' } as Record<string, string>)[operation] ??
      operation
    const pages = group.pages
    let page = pageId ? pages.find((p) => p.id === pageId) : pages.at(-1)
    if (operation === 'open' || (!page && !pageId && operation === 'navigate')) page = await open(group)
    if (!page || closed) throw new Error('未找到指定页面，请先打开网页或检查页面组。')
    const { guest, id } = page
    for (const item of panel.querySelectorAll('webview'))
      (item as HTMLElement).style.display = item === guest ? 'flex' : 'none'
    const base = { sessionId: group.id, pageId: id }
    let details: Record<string, unknown> = {}
    if (operation === 'navigate' || operation === 'open') {
      if (url !== undefined) {
        if (!allowed(url)) throw new Error('内置浏览器拒绝打开该地址。')
        if (input.options?.afterAction && input.options.recorderStepId) {
          const deadline = Date.now() + input.timeoutMs
          while (
            !closed &&
            guest.isConnected &&
            Date.now() < deadline &&
            (guest.isLoading() || guest.getURL() !== url)
          )
            await delay(80)
          if (closed || !guest.isConnected || guest.isLoading() || guest.getURL() !== url)
            throw failure('RECORDED_ROUTE_TIMEOUT')
        } else
          await guest.loadURL(url).catch(() => {
            throw failure('DESKTOP_LOAD_FAILED')
          })
        const problem = pageProblem(guest)
        if (problem) throw failure(problem)
      }
    } else if (operation === 'close-page') {
      page.close()
      pages.splice(pages.indexOf(page), 1)
      return base
    } else details = await act(guest, input)
    const current = visibleUrl(guest.getURL())
    if (current && allowed(current)) status.textContent += ' · ' + new URL(current).host
    return { ...details, ...base, url: current }
  }
  return { run: execute, release }
}

// Keep the socket alive across SPA navigation from the run dialog into the
// execution inspector. The server closes it when this single run terminates.
export async function withDesktopBrowser<T>(
  enabled: boolean,
  title: string,
  submit: (ticket?: string) => Promise<T>,
) {
  if (!enabled) return submit()
  if (!desktopBrowser()) throw new Error('当前客户端未提供内置浏览器。')
  const socket = new WebSocket(eventsUrl() + '?desktop=browser')
  try {
    const execute = executionWindow(socket, title)
    const ticket = await new Promise<string>((resolve, reject) => {
      const fail = () => reject(new Error('内置浏览器连接失败，请重新打开 DSH 工作台。'))
      const timer = window.setTimeout(fail, 10000)
      socket.addEventListener(
        'close',
        () => {
          window.clearTimeout(timer)
          fail()
        },
        { once: true },
      )
      socket.onmessage = (event) => {
        const message = JSON.parse(event.data)
        window.clearTimeout(timer)
        if (typeof message.ticket !== 'string') {
          fail()
          return
        }
        resolve(message.ticket)
      }
    })
    const respond = (data: unknown) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data))
    }
    socket.onmessage = (event) => {
      const { runId, id, input, release } = JSON.parse(event.data)
      if (release) {
        execute.release(release)
        return
      }
      if (!id || !input || !runId) return
      void execute.run(runId, input).then(
        (result) => respond({ id, result }),
        (cause) =>
          respond({
            id,
            code: browserProblem(cause?.code) ? cause.code : undefined,
            error: cause instanceof Error ? cause.message : '内置浏览器操作失败。',
          }),
      )
    }
    return await submit(ticket)
  } catch (error) {
    socket.close()
    throw error
  }
}
