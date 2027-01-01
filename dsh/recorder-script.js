const REDACTED = '[REDACTED]'
export const SENSITIVE_FIELD =
  /(pass(word)?|secret|token|api[-_\s]?key|authorization|cookie|credential|private[-_\s]?key|one[-_\s]?time[-_\s]?code|密码|口令|密钥|验证码|令牌)/i

export function visibleUrl(value) {
  if (!value) return value
  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    for (const name of [...url.searchParams.keys()])
      if (SENSITIVE_FIELD.test(name)) url.searchParams.set(name, REDACTED)
    if (SENSITIVE_FIELD.test(url.hash)) url.hash = ''
    return url.href
  } catch {
    return undefined
  }
}

export function recorderInitScript({ bindingName, sensitivePattern }) {
  const privateField = new RegExp(sensitivePattern, 'i')
  if (window !== window.top || window[bindingName + '_stop']) return
  if (location.href !== 'about:blank' && !/^https?:$/.test(location.protocol)) return
  const controller = new AbortController()
  const listen = { capture: true, signal: controller.signal }
  const send = (payload) => {
    try {
      const binding = window[bindingName]
      if (typeof binding === 'function') return Promise.resolve(binding(payload)).catch(() => {})
    } catch {
      /* Page scripts must not break when recording is unavailable. */
    }
  }
  const sensitive = (element) => {
    const text = [
      element.type,
      element.name,
      element.id,
      element.autocomplete,
      element.getAttribute('aria-label'),
      element.getAttribute('placeholder'),
      ...(element.getAttribute('aria-labelledby') ?? '')
        .split(/\s+/)
        .filter(Boolean)
        .map((id) => element.ownerDocument.getElementById(id)?.textContent),
      ...Array.from(element.labels ?? [], (label) => label.textContent),
    ].join(' ')
    return element.type === 'password' || privateField.test(text)
  }
  const cssPath = (element) => {
    const parts = []
    let current = element
    while (current && current.nodeType === 1 && parts.length < 6) {
      const tag = current.tagName.toLowerCase()
      if (current.id) {
        parts.unshift(`#${CSS.escape(current.id)}`)
        break
      }
      const siblings = Array.from(current.parentElement?.children ?? []).filter(
        (item) => item.tagName === current.tagName,
      )
      parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(current) + 1})` : tag)
      current = current.parentElement
    }
    return parts.join(' > ')
  }
  const locator = (element, operation) => {
    const labels = Array.from(element.labels ?? [])
      .map((label) => {
        // The accessible label of a wrapped control excludes its options.
        const copy = label.cloneNode(true)
        for (const field of copy.querySelectorAll('select, textarea, input, [aria-hidden="true"]')) field.remove()
        return copy.textContent?.trim().replace(/\s+/g, ' ')
      })
      .filter(Boolean)
    const referenced = (element.getAttribute('aria-labelledby') ?? '')
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent)
      .join(' ')
      .trim()
    const name = (referenced || element.getAttribute('aria-label') || labels.join(' ')).trim().replace(/\s+/g, ' ')
    if (name && ['fill', 'check', 'select'].includes(operation)) {
      if (element instanceof HTMLSelectElement)
        return {
          kind: 'getByRole',
          value: element.multiple || element.size > 1 ? 'listbox' : 'combobox',
          options: { name, exact: true },
        }
      const hint = operation === 'fill' && !sensitive(element) && element.getAttribute('placeholder')?.trim()
      return {
        kind: 'getByLabel',
        value: name,
        options: { exact: true, ...(hint && hint.length <= 120 ? { recordedPlaceholder: hint } : {}) },
      }
    }
    if (element.getAttribute('placeholder'))
      return { kind: 'getByPlaceholder', value: element.getAttribute('placeholder'), options: { exact: true } }
    const explicitRole = element.getAttribute('role')
    const implicitRole = element.tagName === 'BUTTON' ? 'button' : element.tagName === 'A' ? 'link' : undefined
    const role = explicitRole || implicitRole
    const text = element.innerText?.trim().replace(/\s+/g, ' ').slice(0, 500)
    if (role && text) return { kind: 'getByRole', value: role, options: { name: text, exact: true } }
    if (element.id) return { kind: 'locator', value: `#${CSS.escape(element.id)}` }
    if (text && ['click', 'double-click'].includes(operation))
      return { kind: 'getByText', value: text, options: { exact: true } }
    return { kind: 'locator', value: cssPath(element) }
  }
  const emit = (event, operation) => {
    if (!event.isTrusted || !(event.target instanceof Element)) return
    let element = event.target
    if (operation === 'click' || operation === 'double-click') {
      element = element.closest('button, a, [role="button"], select') ?? element
      // A native form control can fire both click (including one from its
      // label) and change. Record only the resulting value for stable replay.
      const field = element.closest('label')?.control ?? element
      if (
        field instanceof HTMLSelectElement ||
        (field instanceof HTMLInputElement && ['checkbox', 'radio'].includes(field.type))
      )
        return
    }
    const isSensitive = operation === 'fill' && sensitive(element)
    let value
    if (element instanceof HTMLInputElement && ['checkbox', 'radio'].includes(element.type))
      value = element.checked
    else if (element instanceof HTMLSelectElement && element.multiple)
      value = Array.from(element.selectedOptions).map((option) => option.value)
    else if (operation === 'fill' && 'value' in element)
      value = isSensitive ? '[REDACTED]' : String(element.value).slice(0, 10000)
    else if (operation === 'select') value = String(element.value)
    return send({
      kind: 'interaction',
      operation,
      locator: locator(element, operation),
      value,
      sensitive: isSensitive,
      url: location.href,
    })
  }
  const pending = new Map()
  document.addEventListener(
    'click',
    (event) => {
      if (event.button === 0 && event.detail < 2) emit(event, 'click')
    },
    listen,
  )
  document.addEventListener('dblclick', (event) => emit(event, 'double-click'), listen)
  const flush = (event) => {
    if (!event.isTrusted || !(event.target instanceof Element)) return
    clearTimeout(pending.get(event.target)?.timer)
    pending.delete(event.target)
    const operation =
      event.target instanceof HTMLSelectElement
        ? 'select'
        : event.target instanceof HTMLInputElement && ['checkbox', 'radio'].includes(event.target.type)
          ? 'check'
          : 'fill'
    return emit(event, operation)
  }
  document.addEventListener(
    'input',
    (event) => {
      if (!event.isTrusted || !(event.target instanceof Element)) return
      clearTimeout(pending.get(event.target)?.timer)
      pending.set(event.target, { event, timer: setTimeout(() => flush(event), 250) })
    },
    listen,
  )
  document.addEventListener('change', flush, listen)
  let lastUrl = ''
  const navigation = (afterAction = false) => {
    if (location.href === lastUrl || !/^https?:$/.test(location.protocol)) return
    lastUrl = location.href
    send({
      kind: 'navigation',
      operation: 'navigate',
      url: location.href,
      ...(afterAction === true ? { afterAction: true } : {}),
    })
  }
  // A document opened by a link or a form may replace the whole page.
  // The receiver also checks that a user interaction directly preceded it.
  navigation(!!document.referrer)
  addEventListener('popstate', navigation, listen)
  addEventListener('hashchange', navigation, listen)
  const undo = []
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method]
    const wrapped = function (...args) {
      const result = original.apply(this, args)
      if (!controller.signal.aborted) navigation(true)
      return result
    }
    history[method] = wrapped
    undo.push(() => {
      if (history[method] === wrapped) history[method] = original
    })
  }
  window[bindingName + '_stop'] = async () => {
    controller.abort()
    for (const restore of undo) restore()
    delete window[bindingName + '_stop']
    await Promise.allSettled([...pending.values()].map(({ event }) => flush(event)))
  }
}

// Evaluated only in the leased guest. Pull batches through the webview's
// structured result channel so that form data never enters console logs.
export function installGuestRecorder(init, options) {
  const key = options.bindingName
  const queue = []
  let wake
  window[key] = (event) => {
    if (queue.length < 5000) queue.push(event)
    // Blurring an input can emit change just before a link click. Keep the
    // pending read open for both events so a fast navigation can't strand
    // the click in the old document while the host requests the next batch.
    if (event.operation === 'fill' && wake) setTimeout(wake, 32)
    else wake?.()
  }
  window[key + '_read'] = async (stop) => {
    if (stop) {
      wake?.()
      await window[key + '_stop']?.()
    } else if (!queue.length) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
    return queue.splice(0)
  }
  init(options)
}
