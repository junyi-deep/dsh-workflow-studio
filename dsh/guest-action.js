import { recordedField, recordedText } from '@dsh-workflow/shared'

// Serialize data separately from the fixed functions that operate in the guest.
export function guestActionSource(command) {
  const data = JSON.stringify(JSON.stringify(command))
  return (
    '(' +
    guestAction.toString() +
    ')(JSON.parse(' +
    data +
    '),undefined,' +
    recordedField.toString() +
    ',' +
    recordedText.toString() +
    ')'
  )
}

// This function is serialized into the isolated DSH guest. Its only inputs
// are the requested DOM action and its arguments, never desktop services.
export function guestAction({ operation, locator, value, options = {} }, bound, resolveField, readText) {
  const normalize = (text) =>
    String(text ?? '')
      .trim()
      .replace(/\s+/g, ' ')
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'
  const query = (selector) => Array.from(document.querySelectorAll(selector))
  const opts = locator?.options ?? {}
  const matches = (text, expected = locator.value) =>
    opts.exact
      ? normalize(text) === normalize(expected)
      : normalize(text).toLowerCase().includes(normalize(expected).toLowerCase())
  function label(el) {
    const labelled = el.getAttribute('aria-labelledby')
    if (labelled)
      return labelled
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent)
        .join(' ')
    if (el.hasAttribute('aria-label')) return el.getAttribute('aria-label')
    if (el.labels?.length)
      return Array.from(el.labels, (node) => {
        const copy = node.cloneNode(true)
        for (const field of copy.querySelectorAll('select,textarea,input,[aria-hidden="true"]')) field.remove()
        return copy.textContent
      }).join(' ')
    return ''
  }
  function role(el) {
    if (el.hasAttribute('role')) return el.getAttribute('role')
    if (el.tagName === 'INPUT')
      return (
        {
          checkbox: 'checkbox',
          radio: 'radio',
          submit: 'button',
          button: 'button',
          number: 'spinbutton',
          search: 'searchbox',
        }[el.type] ?? 'textbox'
      )
    return {
      BUTTON: 'button',
      A: 'link',
      TEXTAREA: 'textbox',
      SELECT: el.multiple || el.size > 1 ? 'listbox' : 'combobox',
      OPTION: 'option',
      IMG: 'img',
    }[el.tagName]
  }
  function locate() {
    if (!locator) return [document.body].filter(Boolean)
    switch (locator.kind) {
      case 'locator':
        return query(locator.value).filter(
          (el) =>
            (!opts.hasText || matches(el.textContent, opts.hasText)) &&
            (!opts.hasNotText || !matches(el.textContent, opts.hasNotText)) &&
            (opts.visible === undefined || visible(el) === opts.visible),
        )
      case 'getByPlaceholder':
        return query('[placeholder]').filter((el) => matches(el.getAttribute('placeholder')))
      case 'getByLabel':
        return query('input,select,textarea,button,[aria-label],[aria-labelledby]').filter((el) =>
          matches(label(el)),
        )
      case 'getByRole':
        return query('[role],a,input,select,option,button,textarea,img').filter((el) => {
          if (role(el) !== locator.value || (!opts.includeHidden && !visible(el))) return false
          if (opts.name !== undefined && !matches(label(el) || el.innerText || el.alt || el.value, opts.name))
            return false
          return ['checked', 'disabled', 'selected', 'pressed', 'expanded'].every(
            (key) =>
              opts[key] === undefined ||
              (key in el ? el[key] : el.getAttribute('aria-' + key) === 'true') === opts[key],
          )
        })
      case 'getByText':
        return query('body *:not(script,style,noscript)').filter(
          (el) =>
            matches(el.innerText ?? el.textContent) &&
            !Array.from(el.children).some((child) => matches(child.innerText ?? child.textContent)),
        )
      default:
        return []
    }
  }
  let targets
  if (bound) targets = [bound]
  else if (
    operation === 'fill' &&
    locator?.kind === 'getByLabel' &&
    opts.exact === true &&
    typeof opts.recordedPlaceholder === 'string' &&
    opts.recordedPlaceholder &&
    opts.recordedPlaceholder.length <= 120 &&
    !options.replaySensitive
  ) {
    try {
      targets = [resolveField({ label: locator.value, placeholder: opts.recordedPlaceholder })].filter(Boolean)
    } catch {
      return { ambiguous: true, error: '无法唯一确定录制的输入框。' }
    }
  } else targets = locate()
  const el = targets[0]
  if (operation === 'extract-elements' && targets.length) {
    const attrs = options.attributes ?? []
    const limit = options.limit ?? 20
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Array.isArray(attrs) || attrs.length > 20)
      return { error: '提取参数无效。' }
    return {
      elements: targets.slice(0, limit).map((node) => ({
        tag: node.tagName.toLowerCase(),
        text: normalize(node.innerText ?? node.textContent).slice(0, 10000),
        attributes: Object.fromEntries(attrs.map((key) => [key, node.getAttribute(key)])),
      })),
    }
  }
  if (targets.length > 1) return { ambiguous: true, error: '定位器匹配了多个元素，请缩小范围。' }
  if (operation === 'wait') {
    const state = options.state ?? 'visible'
    const match = { visible: !!el && visible(el), hidden: !el || !visible(el), attached: !!el, detached: !el }[
      state
    ]
    return match ? { state } : { pending: true }
  }
  if (!el || (operation !== 'extract-text' && (!visible(el) || el.disabled))) return { pending: true }
  if (operation === 'extract-text') {
    const text = options.recorderStepId ? readText(el) : (el.innerText ?? el.textContent ?? '')
    return text === null ? { pending: true, processing: true } : { text }
  }
  if (operation === 'scroll') {
    const coords = value && typeof value === 'object' ? value : options
    const x = Number(coords.x ?? 0),
      y = Number(typeof value === 'number' ? value : (coords.y ?? 0))
    if (![x, y].every((n) => Number.isFinite(n) && Math.abs(n) <= 1000000)) return { error: '滚动距离无效。' }
    ;(locator ? el : window).scrollBy(x, y)
    return { x, y }
  }
  el.scrollIntoView({ block: 'center', inline: 'nearest' })
  if (operation === 'click' || operation === 'double-click') {
    el.focus()
    el.click()
    if (operation === 'double-click') {
      el.click()
      el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }))
    }
    return {}
  }
  if (operation === 'check') {
    const checked = value !== false
    if (el.checked !== checked) el.click()
    return el.checked === checked ? { checked } : { error: '无法切换勾选状态。' }
  }
  const fire = (type) => el.dispatchEvent(new Event(type, { bubbles: true }))
  if (operation === 'select' && el instanceof HTMLSelectElement) {
    const values = Array.isArray(value) ? value : [value]
    if (opts.byLabel && values.some((item) => Array.from(el.options).filter((o) => o.label === item).length > 1))
      return { ambiguous: true, error: '多个选项同名。' }
    const selected = values.map((item) =>
      Array.from(el.options).find((option) =>
        typeof item === 'string'
          ? opts.byLabel
            ? option.label === item && !option.matches(':disabled') && !option.hidden
            : option.value === item || option.label === item
          : item && (item.value === option.value || item.label === option.label || item.index === option.index),
      ),
    )
    if (selected.some((o) => !o)) return { pending: true }
    for (const option of el.options) option.selected = selected.includes(option)
    fire('input')
    fire('change')
    return selected.every((o) => o.selected)
      ? { selected: selected.map((o) => o.value) }
      : { error: '无法选择目标选项。' }
  }
  if ((operation === 'fill' || operation === 'type') && typeof value === 'string') {
    el.focus()
    const append = operation === 'type'
    if (el.isContentEditable) el.textContent = (append ? el.textContent : '') + value
    else if (
      (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
      !el.readOnly &&
      el.type !== 'file'
    ) {
      const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
      const set = Object.getOwnPropertyDescriptor(proto, 'value').set
      if (append)
        for (const char of value) {
          set.call(el, el.value + char)
          fire('input')
        }
      else set.call(el, value)
    } else return { error: '目标不是可写输入框。' }
    if (bound && !append && !el.isContentEditable && el.value !== value) return { error: '页面未接受输入值。' }
    if (!append || el.isContentEditable) fire('input')
    fire('change')
    return {}
  }
  return { error: '内置浏览器不支持此操作或参数。' }
}
