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

// Fixed guest code. Neither model instructions nor page scripts are evaluated.
export function readPage(expected: string) {
  if (location.href !== expected) return
  const root = document.querySelector('main') || document.body
  if (!root) return
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let text = ''
  let count = 0
  for (let node = walker.nextNode(); node && ++count <= 20000 && text.length < 16000; node = walker.nextNode()) {
    const el = node.parentElement
    if (
      !el ||
      el.closest(
        'script,style,template,noscript,input,textarea,select,[contenteditable],[hidden],[aria-hidden=true],[role=textbox]',
      ) ||
      (el.closest('form') && !el.closest('output,[role=status]'))
    )
      continue
    const value = node.textContent?.trim()
    if (!value || /password|secret|token|authorization|cookie|密码|密钥|验证码/i.test(value)) continue
    range.selectNodeContents(node)
    if (!range.getClientRects().length || getComputedStyle(el).visibility !== 'visible') continue
    text += value.slice(0, 1000) + '\n'
  }
  return { text: text.slice(0, 16000), selector: root === document.body ? 'body' : 'main' }
}

export type PageControl = {
  action: 'fill' | 'click' | 'check' | 'select'
  name: string
  locator: import('./recording').Locator
  options?: string[]
  confirm: boolean
  element?: HTMLElement
}

// Recompute accessible names at execution time. No page IDs, generated CSS
// paths, arbitrary model selectors or form field values cross the boundary.
export function pageControls(expected: string, bind = false) {
  if (location.href !== expected) return []
  const result: PageControl[] = []
  const clean = (s?: string | null) => s?.trim().replace(/\s+/g, ' ') || ''
  for (const el of document.querySelectorAll<HTMLElement>(
    'a[href],button,input,select,textarea,[role=button],[role=link]',
  )) {
    if (
      !el.getClientRects().length ||
      getComputedStyle(el).visibility !== 'visible' ||
      el.matches(':disabled,[readonly],[aria-disabled=true]') ||
      el.closest('[hidden],[aria-hidden=true],[inert]')
    )
      continue
    const input = el instanceof HTMLInputElement
    if (
      input &&
      !['button', 'submit', 'text', 'number', 'search', 'url', 'email', 'tel', 'checkbox', 'radio'].includes(
        el.type,
      )
    )
      continue
    const label = Array.from((el as HTMLInputElement).labels ?? [], (node) => {
      const copy = node.cloneNode(true) as HTMLElement
      copy.querySelectorAll('input,textarea,select,[aria-hidden=true]').forEach((n) => n.remove())
      return copy.textContent
    }).join(' ')
    const aria =
      clean(
        el
          .getAttribute('aria-labelledby')
          ?.split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent)
          .join(' '),
      ) || clean(el.getAttribute('aria-label'))
    const explicit = aria || clean(label)
    const placeholder = clean(el.getAttribute('placeholder'))
    const action =
      el instanceof HTMLSelectElement
        ? 'select'
        : input && ['checkbox', 'radio'].includes(el.type)
          ? 'check'
          : (input && !['button', 'submit'].includes(el.type)) || el instanceof HTMLTextAreaElement
            ? 'fill'
            : 'click'
    const name = explicit || (action === 'click' ? clean(input ? el.value : el.innerText) : placeholder)
    if (
      !name ||
      name.length > 180 ||
      /pass(word)?|secret|token|api.?key|authorization|cookie|credential|private.?key|one.time.code|cc-|口令|密码|密钥|验证码|令牌|卡号/i.test(
        [name, el.id, el.getAttribute('name'), el.getAttribute('autocomplete'), placeholder].join(' '),
      )
    )
      continue
    if (
      el instanceof HTMLAnchorElement &&
      (el.protocol !== 'https:' ||
        el.download ||
        el.hasAttribute('download') ||
        el.origin !== location.origin ||
        el.target === '_blank')
    )
      continue
    const role =
      el.getAttribute('role') ||
      (el instanceof HTMLAnchorElement
        ? 'link'
        : el instanceof HTMLSelectElement
          ? el.multiple || el.size > 1
            ? 'listbox'
            : 'combobox'
          : 'button')
    const locator: PageControl['locator'] =
      action === 'click' || action === 'select'
        ? {
            kind: 'getByRole',
            value: role,
            options: { name, exact: true, ...(action === 'select' ? { byLabel: true } : {}) },
          }
        : { kind: explicit ? 'getByLabel' : 'getByPlaceholder', value: name, options: { exact: true } }
    if (action === 'fill' && explicit && placeholder && placeholder.length <= 120 && locator.options)
      locator.options.recordedPlaceholder = placeholder
    const confirm =
      (action === 'click' || action === 'check') &&
      ((el.matches('button,input') &&
        (el as HTMLButtonElement).type === 'submit' &&
        !!(el as HTMLButtonElement).form &&
        !((el as HTMLButtonElement).form?.method === 'get' && /^(?:search|find|搜索|查询|查找)$/i.test(name))) ||
        /\b(?:delete|remove|purchase|pay|submit|publish|send|confirm|transfer|subscribe|order|save|invite|upload|sign in|log in|log out|authorize|agree|accept terms)\b|保存|邀请|上传|登录|删除|移除|付款|支付|提交|发布|发送|确认|转账|订阅|下单|注销|购买|授权|同意/i.test(
          name,
        ))
    result.push({
      action,
      name,
      locator,
      confirm,
      ...(bind ? { element: el } : {}),
      ...(el instanceof HTMLSelectElement
        ? {
            options: Array.from(el.options)
              .filter((o) => !o.matches(':disabled') && !o.hidden && o.label.length <= 100)
              .slice(0, 30)
              .map((o) => o.label),
          }
        : {}),
    })
    if (!bind && result.length >= 200) break
  }
  return result
}
