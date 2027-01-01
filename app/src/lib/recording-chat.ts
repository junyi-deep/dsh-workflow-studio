import { describeSelection } from './recording-page'
import { connectRecordingBrowser, type RecordingState } from './recording-browser'
import type { Guest } from './dsh-browser'
import type { RecorderStep } from './recording'

// The native editor mounts asynchronously in the parent document. If the
// user already chose a field or started typing, leave focus where they put it.
function focusComposer(panel: HTMLDialogElement, mount: Element, signal: AbortSignal) {
  const doc = panel.ownerDocument
  const pending = new AbortController()
  const done = () => pending.abort()
  const focus = () => {
    if (pending.signal.aborted || !panel.open || mount.closest('[hidden]')) return done()
    const editor = mount.querySelector<HTMLElement>('[contenteditable="true"]')
    if (!editor) return
    done()
    editor.focus({ preventScroll: true })
  }
  const observer = new MutationObserver(focus)
  const timer = window.setTimeout(done, 15000)
  pending.signal.addEventListener(
    'abort',
    () => {
      observer.disconnect()
      window.clearTimeout(timer)
      signal.removeEventListener('abort', done)
    },
    { once: true },
  )
  signal.addEventListener('abort', done, { once: true })
  for (const type of ['keydown', 'pointerdown'])
    doc.addEventListener(type, done, { capture: true, signal: pending.signal })
  observer.observe(mount, { childList: true, subtree: true })
  queueMicrotask(focus)
}

export function setupRecordingChat(
  panel: HTMLDialogElement,
  guest: Guest,
  steps: RecorderStep[],
  enabled: boolean,
  state: RecordingState,
) {
  const controller = new AbortController()
  const doc = panel.ownerDocument
  const toolbar = panel.querySelector('form')!
  const toggle = doc.createElement('button')
  toggle.type = 'button'
  toggle.textContent = 'DSH 对话'
  const mark = doc.createElement('button')
  mark.type = 'button'
  mark.textContent = '框选标注'
  toolbar.querySelector('output')!.after(toggle, mark)
  const layout = doc.createElement('div')
  layout.className = 'workflow-recording-layout'
  layout.innerHTML = `<aside hidden>
    <header><strong>DSH 会话</strong><button type="button">引用步骤</button></header>
    <div class="workflow-native-chat"><span>正在连接 DSH 会话…</span></div>
    <section hidden>
      <textarea rows="5" aria-label="标注内容" maxlength="2600"></textarea>
      <footer class="workflow-mark-tools"><button type="button">取消</button><button type="button">加入对话</button></footer>
    </section>
    <div class="workflow-mark-feedback" role="status"></div><small role="status"></small>
  </aside><div class="workflow-guest-page"><div hidden class="workflow-select"><span>点击元素或拖动框选 · Esc 取消</span><i></i></div></div>`
  const aside = layout.querySelector('aside')!
  const mount = layout.querySelector('.workflow-native-chat')!
  const note = layout.querySelector('section')!
  const textarea = layout.querySelector('textarea')!
  const feedback = layout.querySelector<HTMLElement>('.workflow-mark-feedback')!
  const status = layout.querySelector('small')!
  let tools: ReturnType<typeof connectRecordingBrowser> | undefined
  const page = layout.querySelector('.workflow-guest-page')!
  const mask = layout.querySelector<HTMLElement>('.workflow-select')!
  const rect = mask.querySelector('i')!
  const [useSteps, cancel, insert] = layout.querySelectorAll('button')
  page.prepend(guest)
  panel.append(layout)
  let connected = false
  let quote: ((text: string) => boolean) | undefined
  function display(open: boolean, focus = true) {
    toggle.setAttribute('aria-pressed', String(open))
    aside.hidden = !open
    if (open && focus && note.hidden) focusComposer(panel, mount, controller.signal)
    if (!open || connected) return
    connected = true
    const attempt = new AbortController()
    const bind = AbortSignal.any([controller.signal, attempt.signal])
    const timer = window.setTimeout(() => fail(), 15000)
    bind.addEventListener('abort', () => window.clearTimeout(timer), { once: true })
    const fail = () => {
      if (bind.aborted) return
      attempt.abort()
      const retry = doc.createElement('button')
      retry.type = 'button'
      retry.textContent = '重试'
      retry.onclick = () => {
        connected = false
        mount.textContent = '正在连接 DSH 会话…'
        display(true)
      }
      mount.replaceChildren('无法创建 DSH 会话，仍可手动录制或复制标注。', retry)
      insert.textContent = '复制标注'
    }
    const ready = (add: typeof quote, sessionId: string) => {
      if (bind.aborted) return
      window.clearTimeout(timer)
      if (sessionId) tools = connectRecordingBrowser(sessionId, guest, steps, bind, status, state)
      insert.textContent = '加入对话'
      mount.replaceChildren()
      quote = add
    }
    const event = new CustomEvent('workflow-recording-chat', {
      cancelable: true,
      detail: {
        mount,
        signal: bind,
        ready,
        fail,
        begin: () => tools?.begin(),
        finish: () => tools?.finish(),
        noAction: () => tools?.noAction(),
      },
    })
    if (window.frameElement?.dispatchEvent(event) !== false) fail()
  }
  function edit(text: string) {
    display(true, false)
    note.hidden = false
    textarea.value = text
    feedback.textContent = '可编辑内容，加入对话后由你确认发送。'
    textarea.focus()
    textarea.setSelectionRange(text.length, text.length)
  }
  toggle.onclick = () => display(aside.hidden)
  useSteps.onclick = () =>
    edit(
      [
        '最近录制步骤（已省略输入值）',
        ...steps.slice(-12).map((item, index) => {
          const target =
            item.operation === 'navigate' && item.url
              ? new URL(item.url).host
              : item.sensitive
                ? '敏感字段'
                : (item.locator?.options?.name ?? item.locator?.value)
          return (
            Math.max(0, steps.length - 12) +
            index +
            1 +
            '. ' +
            item.operation +
            ' ' +
            String(target ?? '').slice(0, 80)
          )
        }),
        '我的问题：',
      ].join('\n'),
    )
  cancel.onclick = () => {
    note.hidden = true
    feedback.textContent = ''
  }
  insert.onclick = async () => {
    if (!textarea.value.trim()) return
    try {
      if (!quote && insert.textContent === '复制标注') {
        await navigator.clipboard.writeText(textarea.value)
        feedback.textContent = '标注已复制。'
      } else if (quote?.(textarea.value)) feedback.textContent = '已加入 DSH 草稿，请检查后发送。'
      else {
        feedback.textContent = '会话尚未就绪，请稍后重试。'
        return
      }
      note.hidden = true
    } catch {
      feedback.textContent = '无法插入，请手动复制标注。'
    }
  }
  let start: { x: number; y: number } | undefined
  function selecting(active: boolean) {
    mark.setAttribute('aria-pressed', String(active))
    mask.hidden = !active
    rect.hidden = true
    start = undefined
  }
  mark.onclick = () => {
    selecting(mask.hidden)
    if (!mask.hidden) {
      mask.tabIndex = 0
      mask.focus()
    }
  }
  mask.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !mask.hidden) {
      e.stopPropagation()
      e.preventDefault()
      selecting(false)
    }
  })
  function point(e: PointerEvent) {
    const bounds = mask.getBoundingClientRect()
    return {
      x: Math.min(1, Math.max(0, (e.clientX - bounds.left) / bounds.width)),
      y: Math.min(1, Math.max(0, (e.clientY - bounds.top) / bounds.height)),
    }
  }
  function area(e: PointerEvent) {
    const end = point(e),
      from = start ?? end
    return {
      x: Math.min(from.x, end.x),
      y: Math.min(from.y, end.y),
      w: Math.abs(from.x - end.x),
      h: Math.abs(from.y - end.y),
    }
  }
  mask.onpointerdown = (e) => {
    if (e.button !== 0) return
    mask.setPointerCapture(e.pointerId)
    start = point(e)
  }
  mask.onpointermove = (e) => {
    if (!start) return
    const { x, y, w, h } = area(e)
    rect.hidden = false
    Object.assign(rect.style, {
      left: x * 100 + '%',
      top: y * 100 + '%',
      width: w * 100 + '%',
      height: h * 100 + '%',
    })
  }
  mask.onpointercancel = () => selecting(false)
  mask.onpointerup = async (e) => {
    if (!start) return
    const box = area(e)
    selecting(false)
    try {
      const url = new URL(guest.getURL())
      if (!['http:', 'https:'].includes(url.protocol)) throw Error()
      const info = await guest.executeJavaScript(
        '(' + describeSelection.toString() + ')(' + JSON.stringify(box) + ')',
      )
      if (controller.signal.aborted || !Array.isArray(info)) return
      const location = [box.x, box.y, box.w, box.h].map((n) => Math.round(n * 100) + '%').join(' / ')
      edit(
        [
          '网页标注 · ' + url.host,
          '位置（左、上、宽、高） ' + location,
          ...info
            .slice(0, 10)
            .filter((v) => typeof v === 'string')
            .map((v) => '• ' + v.slice(0, 160)),
          '说明：',
        ].join('\n'),
      )
    } catch {
      display(true)
      feedback.textContent = '请等页面加载完成后重新框选。'
    }
  }
  display(enabled)
  return { display, close: () => controller.abort() }
}
