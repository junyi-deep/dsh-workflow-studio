import {
  installGuestRecorder,
  recorderInitScript,
  SENSITIVE_FIELD,
  visibleUrl,
} from '../../../dsh/recorder-script.js'
import { locatorKinds, protectStep, validAddress, type RecorderStep } from './recording'
import styles from './dsh-browser.css?inline'
import { setupRecordingChat } from './recording-chat'

type Bridge = {
  acquire(workspace: string): Promise<{ lease: string; partition: string }>
  release(lease: string): Promise<void>
  onOpenRequested(lease: string, listener: (url: string) => void): () => void
}
export type Guest = HTMLElement & {
  loadURL(url: string): Promise<void>
  getURL(): string
  executeJavaScript(source: string): Promise<unknown>
  isLoading(): boolean
  capturePage(): Promise<{ toDataURL(): string }>
}
export const guestPartitionKey = 'dsh-workflow-studio/recorder'
export function createGuestPanel(title: string) {
  const doc = window.parent.document
  const panel = doc.createElement('dialog')
  panel.className = 'workflow-guest'
  panel.setAttribute('aria-label', title)
  const style = doc.createElement('style')
  style.textContent = styles
  panel.append(style)
  return panel
}
export function createGuest(lease: string, partition: string) {
  const guest = window.parent.document.createElement('webview') as Guest
  guest.setAttribute('name', lease)
  guest.setAttribute('partition', partition)
  guest.setAttribute('allowpopups', '')
  guest.setAttribute('src', 'about:blank#' + lease)
  return guest
}
export function desktopBrowser() {
  if (!window.__DSH_WORKFLOW_HOSTED__ || !window.frameElement) return
  const host = window.parent as Window & { dshDesktop?: { protocolVersion: number; browser?: Bridge } }
  const desktop = host.dshDesktop
  if (
    desktop?.protocolVersion === 1 &&
    typeof desktop.browser?.acquire === 'function' &&
    typeof desktop.browser.release === 'function' &&
    typeof desktop.browser.onOpenRequested === 'function'
  )
    return desktop.browser
}

export function allowed(url: string) {
  if (url.length > 8192 || !validAddress(url)) return false
  const target = new URL(url)
  return (
    target.origin !== window.location.origin && !['ipc.localhost', 'tauri.localhost'].includes(target.hostname)
  )
}

// Only copy fields the recorder understands. A guest may replace any of its
// page globals, including the binding, and return arbitrary structured data.
function accept(steps: RecorderStep[], raw: unknown) {
  if (!raw || typeof raw !== 'object' || steps.length >= 5000) return
  const { kind, operation, url, locator, value, sensitive } = raw as RecorderStep & { kind?: string }
  if (typeof url !== 'string' || !allowed(url)) return
  const step: RecorderStep = {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    operation,
    url: visibleUrl(url),
  }
  const previous = steps.at(-1)
  if (kind === 'navigation' && operation === 'navigate') {
    if (previous?.operation !== 'navigate' || previous.url !== step.url) steps.push(step)
    return
  }
  if (
    kind !== 'interaction' ||
    !['click', 'double-click', 'fill', 'check', 'select'].includes(operation) ||
    !locator ||
    !locatorKinds.includes(locator.kind) ||
    typeof locator.value !== 'string' ||
    !locator.value.trim() ||
    locator.value.length > 4096
  )
    return
  const name = locator.options?.name
  step.locator = {
    kind: locator.kind,
    value: locator.value,
    ...(locator.kind === 'locator'
      ? {}
      : { options: { exact: true, ...(typeof name === 'string' ? { name: name.slice(0, 500) } : {}) } }),
  }
  if (operation === 'check') {
    if (typeof value !== 'boolean') return
    step.value = value
  } else if (operation === 'select' || operation === 'fill') {
    if (typeof value === 'string') step.value = value.slice(0, 10000)
    else if (
      operation === 'select' &&
      Array.isArray(value) &&
      value.length <= 500 &&
      value.every((item) => typeof item === 'string' && item.length <= 10000)
    )
      step.value = value
    else return
    if (operation === 'fill' && sensitive === true) step.sensitive = true
  }
  if (
    previous &&
    JSON.stringify(previous.locator) === JSON.stringify(step.locator) &&
    ((previous.operation === 'fill' && operation === 'fill') ||
      (previous.operation === 'click' && operation === 'double-click'))
  )
    steps.pop()
  steps.push(protectStep(step))
}

export type DesktopRecording = Awaited<ReturnType<typeof startDesktopRecording>>

export async function startDesktopRecording(
  initial: string,
  finish: () => void,
  replacing: boolean,
  withChat = false,
) {
  const bridge = desktopBrowser()
  if (!bridge) throw new Error('当前客户端未提供 DSH 内置浏览器。')
  if (initial && !allowed(initial)) throw new Error('请填写 DSH 以外的 HTTP 或 HTTPS 网页地址。')
  // The DSH bridge binds the lease to the main frame. Only this guest is
  // instrumented. Sidebar tabs and their session partitions are untouched.
  const doc = window.parent.document
  const panel = createGuestPanel('DSH 内置浏览器')
  panel.insertAdjacentHTML(
    'beforeend',
    `<form>
    <strong>DSH 内置浏览器</strong>
    <input type="url" required aria-label="内置浏览器地址" placeholder="输入 https:// 网址" autocomplete="off" />
    <button type="submit">前往</button>
    <output>准备中…</output>
    <button type="button">返回录制器</button>
    <button type="button" class="finish">停止录制</button>
  </form><div role="alert"></div>`,
  )
  const address = panel.querySelector('input')!
  const status = panel.querySelector('output')!
  const warning = panel.querySelector('div')!
  const [, back, done] = panel.querySelectorAll('button')
  const steps: RecorderStep[] = []
  const bindingName = '__workflow_' + crypto.randomUUID().replaceAll('-', '')
  const install =
    '(' +
    installGuestRecorder.toString() +
    ')(' +
    recorderInitScript.toString() +
    ',' +
    JSON.stringify({ bindingName, sensitivePattern: SENSITIVE_FIELD.source }) +
    ')'
  const read = 'window.' + bindingName + '_read'
  let epoch = 0
  let closing = false
  let disposed = false
  let ready = false
  let unsubscribe: (() => void) | undefined
  let chat: ReturnType<typeof setupRecordingChat> | undefined
  let reading: Promise<void> | undefined
  const { lease, partition } = await bridge.acquire(guestPartitionKey)
  const guest = createGuest(lease, partition)
  const timeout = window.setTimeout(() => {
    warning.textContent = '内置浏览器启动超时，请停止录制后重试。'
  }, 12000)
  function dispose() {
    if (disposed) return
    disposed = true
    closing = true
    epoch++
    window.clearTimeout(timeout)
    window.removeEventListener('pagehide', dispose)
    chat?.close()
    panel.remove()
    unsubscribe?.()
    void bridge!.release(lease).catch(() => {})
  }
  function navigate(url: string) {
    if (!allowed(url)) {
      warning.textContent = '请输入 DSH 以外的 HTTP 或 HTTPS 网页地址。'
      return
    }
    warning.textContent = ''
    address.value = visibleUrl(url) ?? ''
    guest.loadURL(url).catch(() => {
      warning.textContent = '页面加载失败，请检查网址或网络连接。'
    })
  }
  function append(batch: unknown) {
    if (!Array.isArray(batch)) throw new Error('Invalid recorder data')
    for (const item of batch.slice(0, 5000)) accept(steps, item)
    status.textContent = '录制中 · ' + steps.length + ' 步'
    if (steps.length >= 5000) warning.textContent = '已达到 5000 步录制上限，请停止录制。'
  }
  async function observe(page: number) {
    try {
      await guest.executeJavaScript(install)
      while (!closing && page === epoch && steps.length < 5000) {
        const batch = await guest.executeJavaScript(read + '(false)')
        if (page === epoch) append(batch)
      }
    } catch {
      if (!closing && page === epoch) warning.textContent = '无法采集此页，请重新打开网址或改用独立浏览器。'
    }
  }
  async function stop() {
    if (!closing) {
      closing = true
      try {
        if (reading) {
          const flush = async () => {
            const last = await guest.executeJavaScript(read + '(true)')
            await reading
            append(last)
          }
          await Promise.race([flush(), new Promise((resolve) => window.setTimeout(resolve, 1000))])
        }
      } catch {
        /* A page may have navigated away while stopping. */
      } finally {
        dispose()
      }
    }
    return steps.slice()
  }
  function show() {
    if (!panel.open) panel.showModal()
    if (!address.value) address.focus()
  }
  try {
    window.addEventListener('pagehide', dispose, { once: true })
    guest.setAttribute('aria-label', '录制网页')
    guest.addEventListener('did-navigate-in-page', (event) => {
      const navigation = event as Event & { isMainFrame: boolean; url: string }
      if (navigation.isMainFrame && allowed(navigation.url) && doc.activeElement !== address)
        address.value = visibleUrl(navigation.url) ?? ''
    })
    guest.addEventListener('dom-ready', () => {
      if (closing) return
      epoch++
      if (!ready) {
        ready = true
        window.clearTimeout(timeout)
        status.textContent = '录制中 · 0 步'
        if (initial) navigate(initial)
        return
      }
      const url = guest.getURL()
      if (!allowed(url)) {
        warning.textContent = '此页面不支持录制。'
        return
      }
      warning.textContent = ''
      address.value = visibleUrl(url) ?? ''
      reading = observe(epoch)
    })
    guest.addEventListener('did-fail-load', (event) => {
      const failure = event as Event & { isMainFrame: boolean; errorCode: number }
      if (failure.isMainFrame && failure.errorCode !== -3)
        warning.textContent = '页面加载失败，请检查网址或网络连接。'
    })
    unsubscribe = bridge.onOpenRequested(lease, navigate)
    panel.querySelector('form')!.onsubmit = (event) => {
      event.preventDefault()
      if (ready) navigate(address.value.trim())
    }
    back.onclick = () => panel.close()
    if (replacing) {
      done.remove()
      back.textContent = '选择替换步骤'
    } else
      done.onclick = () => {
        done.disabled = true
        finish()
      }
    doc.body.append(panel)
    chat = setupRecordingChat(panel, guest, steps, withChat)
    show()
    return {
      steps,
      show,
      stop,
      initialUrl: visibleUrl(initial),
      openChat: () => {
        chat?.display(true)
        show()
      },
    }
  } catch (error) {
    dispose()
    throw error
  }
}
