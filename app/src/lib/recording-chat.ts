import type { Guest } from './dsh-browser'
import type { RecorderStep } from './recording'

// Executed in the guest. Return element hints only, never input values, raw
// markup, storage, URL parameters or screenshots of surrounding content.
export function describeSelection(box: { x: number; y: number; w: number; h: number }) {
  const left = box.x * innerWidth,
    top = box.y * innerHeight,
    width = box.w * innerWidth,
    height = box.h * innerHeight
  const point = width < 5 && height < 5
  const hit = document.elementFromPoint(left + width / 2, top + height / 2)
  const controls = 'button,a,input,textarea,select,[role],label,[contenteditable]'
  const nodes = point
    ? [hit?.closest(controls) ?? hit]
    : Array.from(document.querySelectorAll(controls)).filter((el) => {
        const r = el.getBoundingClientRect()
        return (
          r.width > 0 &&
          r.height > 0 &&
          r.left < left + width &&
          r.top < top + height &&
          r.right > left &&
          r.bottom > top &&
          getComputedStyle(el).visibility !== 'hidden'
        )
      })
  if (!nodes.length) nodes.push(hit)
  return nodes.slice(0, 10).map((el) => {
    if (!el) return ''
    const tag = el.tagName.toLowerCase()
    const role = el.getAttribute('role')
    const sensitive =
      el.matches('input[type=password],input[type=hidden],[autocomplete=one-time-code],[contenteditable]') ||
      /pass|token|secret|验证码|密码/i.test(
        [el.id, el.getAttribute('name'), el.getAttribute('placeholder')].join(' '),
      )
    if (sensitive) return tag + '（敏感字段，已隐藏内容）'
    const text =
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      (el.matches('button,a,label,[role=button]') ? el.textContent : '')
    return [
      tag + (el.id ? '#' + CSS.escape(el.id).slice(0, 64) : ''),
      role ? 'role=' + role : '',
      text?.trim().replace(/\s+/g, ' ').slice(0, 70),
    ]
      .filter(Boolean)
      .join(' ')
  })
}

export function setupRecordingChat(
  panel: HTMLDialogElement,
  guest: Guest,
  steps: RecorderStep[],
  enabled: boolean,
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
    <small role="status"></small>
  </aside><div class="workflow-guest-page"><div hidden class="workflow-select"><span>点击元素或拖动框选 · Esc 取消</span><i></i></div></div>`
  const aside = layout.querySelector('aside')!
  const mount = layout.querySelector('.workflow-native-chat')!
  const note = layout.querySelector('section')!
  const textarea = layout.querySelector('textarea')!
  const feedback = layout.querySelector('small')!
  const page = layout.querySelector('.workflow-guest-page')!
  const mask = layout.querySelector<HTMLElement>('.workflow-select')!
  const rect = mask.querySelector('i')!
  const [useSteps, cancel, insert] = layout.querySelectorAll('button')
  page.prepend(guest)
  panel.append(layout)
  let connected = false
  let quote: ((text: string) => boolean) | undefined
  function display(open: boolean) {
    toggle.setAttribute('aria-pressed', String(open))
    aside.hidden = !open
    if (!open || connected) return
    connected = true
    const fail = () => {
      mount.textContent = '无法创建 DSH 会话，请检查客户端的会话权限和对话组件。仍可录制或复制标注。'
      insert.textContent = '复制标注'
    }
    const ready = (add: typeof quote) => {
      mount.replaceChildren()
      quote = add
    }
    const event = new CustomEvent('workflow-recording-chat', {
      cancelable: true,
      detail: { mount, signal: controller.signal, ready, fail },
    })
    if (window.frameElement?.dispatchEvent(event) !== false) fail()
  }
  function edit(text: string) {
    display(true)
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
  panel.addEventListener('cancel', (e) => {
    if (!mask.hidden) {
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
