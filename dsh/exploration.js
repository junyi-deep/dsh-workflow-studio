import { randomUUID } from 'node:crypto'
import { launchChromium } from './chromium.js'
import { setTimeout as delay } from 'node:timers/promises'

function problem(code, message) {
  return Object.assign(new Error(message), { code })
}
const blocked = () => problem('EXPLORATION_BLOCKED', '探索仅限指定的本机站点和可见控件，不允许敏感操作。')
const invalid = () => problem('EXPLORATION_ACTION', '请使用当前控件支持的操作、选择器和参数。')
const changed = () => problem('EXPLORATION_TARGET', '目标不可用或未唯一匹配，请重新观察当前页面。')
const secret = /pass(word)?|token|secret|api[-_]?key|auth|cookie|credential|session|密码|口令|密钥|验证码|令牌/i

function localStart(value) {
  if (
    typeof value !== 'string' ||
    value.length > 4096 ||
    !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?(?:[/?#]|$)/i.test(value) ||
    !URL.canParse(value)
  )
    throw blocked()
  const url = new URL(value)
  if (
    url.username ||
    url.password ||
    [...url.searchParams.keys()].some((key) => secret.test(key)) ||
    secret.test(url.hash)
  )
    throw blocked()
  return url
}

// No GET, browser state or cookies until the explicitly chosen starting
// endpoint opts in to disposable, repeatable runs. Never follow a redirect.
export async function assertSandbox(url, signal) {
  const start = localStart(url)
  const timeout = AbortSignal.timeout(4500)
  try {
    const response = await fetch(start, {
      method: 'HEAD',
      redirect: 'manual',
      credentials: 'omit',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (response.ok && response.headers.get('x-workflow-studio-sandbox') === 'disposable') return start
  } catch {
    signal?.throwIfAborted()
  }
  throw problem('EXPLORATION_SANDBOX', '本机站点未声明可重复测试环境，未访问或提交任何业务页面。')
}

// Playwright routes only intercept the first request of a redirect chain.
// Pause every Chromium request before dispatch, including 307/308 redirects,
// and restrict new documents before their own scripts can open other targets.
export async function guardContext(context, origin) {
  origin = localStart(origin).origin
  await context.routeWebSocket('**/*', (socket) => socket.close())
  let page,
    pending,
    denied = false
  function deny() {
    denied = true
  }
  function attach(next) {
    if (next === page) return
    if (page || next.url() !== 'about:blank') {
      deny()
      void next.close().catch(() => {})
      return
    }
    page = next
    pending = protectPage(context, page, origin, deny).catch(deny)
  }
  function check() {
    if (denied) throw blocked()
  }
  async function ready(next) {
    if (!page || next !== page) throw blocked()
    await pending
    check()
  }
  context.on('page', attach)
  for (const current of context.pages()) attach(current)
  if (page) await ready(page)
  return { ready, check }
}

async function protectPage(context, page, origin, deny) {
  page.on('download', (file) => {
    deny()
    void file.cancel().catch(() => {})
  })
  page.on('dialog', (dialog) => {
    deny()
    void dialog.dismiss().catch(() => {})
  })
  const cdp = await context.newCDPSession(page)
  const main = (await cdp.send('Page.getFrameTree')).frameTree.frame.id
  const csp = [
    'sandbox allow-forms allow-same-origin allow-scripts',
    "form-action 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-src 'none'",
    "worker-src 'none'",
    "img-src 'self' data: blob:",
  ].join('; ')
  cdp.on('Fetch.requestPaused', async (event) => {
    const { requestId, request, responseStatusCode, responseHeaders, resourceType, frameId } = event
    const document = resourceType === 'Document'
    const stop = async () => {
      if (document || !['GET', 'HEAD'].includes(request.method)) deny()
      await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {})
    }
    try {
      const target = new URL(request.url)
      if (
        target.origin !== origin ||
        target.username ||
        target.password ||
        (document && frameId !== main) ||
        !['GET', 'HEAD', 'POST', 'OPTIONS'].includes(request.method)
      ) {
        return stop()
      }
      if (
        responseHeaders?.some((h) => h.name.toLowerCase() === 'content-disposition' && /attachment/i.test(h.value))
      )
        return stop()
      const redirect = responseHeaders?.find((h) => h.name.toLowerCase() === 'location')?.value
      if (
        redirect &&
        [301, 302, 303, 307, 308].includes(responseStatusCode) &&
        new URL(redirect, target).origin !== origin
      )
        return stop()
      if (
        document &&
        responseStatusCode &&
        responseHeaders &&
        ![204, 205, 301, 302, 303, 304, 307, 308].includes(responseStatusCode)
      ) {
        // Chromium may already have parsed document policy by the time it
        // receives continueResponse(). Re-serve these bytes via the protocol
        // so the sandbox is applied to the very first script, without a
        // second network request or a replay of a form submission.
        const limit = 4 * 1024 * 1024
        if (responseHeaders.some((h) => h.name.toLowerCase() === 'content-length' && Number(h.value) > limit))
          return stop()
        const data = await cdp.send('Fetch.getResponseBody', { requestId })
        const body = data.base64Encoded ? data.body : Buffer.from(data.body).toString('base64')
        if (body.length > Math.ceil(limit / 3) * 4) return stop()
        const headers = responseHeaders.filter(
          (h) => !['content-length', 'content-encoding', 'transfer-encoding'].includes(h.name.toLowerCase()),
        )
        await cdp.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: responseStatusCode,
          responsePhrase: event.responseStatusText ?? '',
          responseHeaders: [...headers, { name: 'Content-Security-Policy', value: csp }],
          body,
        })
      } else {
        await cdp.send('Fetch.continueRequest', { requestId })
      }
    } catch {
      await stop()
    }
  })
  await cdp.send('Fetch.enable', {
    patterns: [{ requestStage: 'Request' }, { resourceType: 'Document', requestStage: 'Response' }],
  })
}

// Serialized by Playwright. Only this fixed inspector runs inside the page.
// Never use an input's value, form data, DOM HTML, storage or cookies as model context.
function inspect({ extract, failureOrigin } = {}) {
  if (failureOrigin && location.origin !== failureOrigin) return null
  const hidden =
    'template,script,style,noscript,svg,[hidden],[aria-hidden=true],[contenteditable],[inert],[data-sensitive]'
  const privateField =
    /pass(word)?|secret|token|api[-_ ]?key|auth|cookie|credential|one[-_ ]?time[-_ ]?code|cc-number|cc-csc|密码|口令|密钥|验证码|令牌/i
  const compact = (value, max = 100) => value?.trim().replace(/\s+/g, ' ').slice(0, max)
  function visible(el) {
    return (
      !el.closest(hidden) &&
      el.getClientRects().length > 0 &&
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
  }
  function text(el, limit = 100) {
    if (!el) return ''
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let result = ''
    for (let node; result.length < limit && (node = walker.nextNode());) {
      const parent = node.parentElement
      if (!parent || parent.closest('input,textarea,select') || !visible(parent)) continue
      const value = compact(node.textContent, limit)
      if (value) result += (result ? ' ' : '') + value
    }
    return result.slice(0, limit)
  }
  function unique(el, attr) {
    const id = el.getAttribute(attr)
    if (!id || !/^[a-z0-9_.:-]{1,88}$/i.test(id)) return
    const selector = attr === 'id' ? '#' + CSS.escape(id) : el.localName + '[' + attr + '="' + id + '"]'
    if (document.querySelectorAll(selector).length === 1) return selector
  }
  function selector(el) {
    const named = unique(el, 'id') || unique(el, 'data-testid') || unique(el, 'name')
    if (named) return named
    const path = []
    for (let e = el; e && e !== document.body && path.length < 12; e = e.parentElement) {
      const tag = e.localName
      const peers = Array.from(e.parentElement.children).filter((other) => other.localName === tag)
      path.unshift(peers.length === 1 ? tag : tag + ':nth-of-type(' + (peers.indexOf(e) + 1) + ')')
    }
    return 'body > ' + path.join(' > ')
  }
  const controls = []
  let remaining = 25000
  const interactive =
    'a[href],button,input,select,textarea,summary,[role=button],[role=tab],[role=link],[role=checkbox],[role=radio]'
  const results = '[id],[data-testid],h1,h2,output,[role=status],[role=alert],table'
  for (const query of [interactive, results]) {
    for (const el of document.body.querySelectorAll(query)) {
      if (controls.length >= 75 || remaining <= 0) break
      const action = query === interactive
      if (!visible(el) || (!action && el.matches(interactive))) continue
      const tag = el.localName
      const type = el.getAttribute('type')?.toLowerCase()
      if (['password', 'file', 'hidden', 'image', 'reset'].includes(type)) continue
      const label = compact(
        el.getAttribute('aria-label') || text(el.labels?.[0]) || el.getAttribute('placeholder') || text(el),
      )
      if (
        privateField.test(
          [
            el.id,
            el.getAttribute('name'),
            el.getAttribute('autocomplete'),
            el.getAttribute('data-testid'),
            label,
          ].join(' '),
        )
      )
        continue
      if (!action && (!label || el.querySelector('input,textarea,select,[contenteditable]'))) continue
      const anchor = el.closest('a')
      const dest = anchor?.href || el.getAttribute('formaction') || el.form?.action
      const target = anchor?.target || el.getAttribute('formtarget') || el.form?.target
      if (anchor?.hasAttribute('download') || (target && target !== '_self')) continue
      if (dest) {
        if (!URL.canParse(dest, location.href)) continue
        const parsed = new URL(dest, location.href)
        if (
          parsed.protocol !== location.protocol ||
          parsed.origin !== location.origin ||
          parsed.username ||
          parsed.password
        )
          continue
      }
      const key = selector(el)
      if (
        !key ||
        key.length > 420 ||
        document.querySelector(key) !== el ||
        document.querySelectorAll(key).length !== 1
      )
        continue
      const entry = { selector: key, tag, type, label, actions: [] }
      if (el.required || el.getAttribute('aria-required') === 'true') entry.required = true
      if (action && el.matches(':invalid,[aria-invalid=true]')) entry.invalid = true
      for (const state of ['pressed', 'expanded', 'checked']) {
        const flag = el.getAttribute('aria-' + state)
        if (flag === 'true' || flag === 'false') entry[state] = flag === 'true'
      }
      if (el.matches(':disabled,[aria-disabled=true]')) entry.disabled = true
      else if (!action) entry.actions = ['extract-text']
      else if (tag === 'select') {
        entry.actions = ['select']
        entry.options = Array.from(el.options)
          .filter((o) => !o.disabled && !o.hidden && o.value.length <= 150)
          .slice(0, 40)
          .map((o) => ({ value: o.value, label: compact(o.label) }))
      } else if (tag === 'input' && ['radio', 'checkbox'].includes(type)) {
        entry.actions = ['check', 'click']
        entry.checked = el.checked
      } else if (tag === 'textarea' || (tag === 'input' && !['submit', 'button'].includes(type))) {
        if (!el.readOnly) entry.actions = ['fill']
      } else entry.actions = ['click']
      remaining -= JSON.stringify(entry).length
      if (remaining >= 0) controls.push(entry)
    }
  }
  const result = { title: compact(document.title), text: text(document.body, 2200), controls }
  if (extract && controls.some((c) => c.selector === extract && c.actions.includes('extract-text')))
    result.extracted = text(document.querySelector(extract), 2000)
  return result
}

// Keep replay errors useful even when an HTML form blocked navigation. Do
// not copy the document text, entered values, browser diagnostics or URLs.
export async function failureContext(page, origin) {
  let timer
  try {
    const allowed = localStart(origin).origin
    if (new URL(page.url()).origin !== allowed) return ''
    const snapshot = await Promise.race([
      page.evaluate(inspect, { failureOrigin: allowed }),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), 950)
      }),
    ])
    if (!snapshot || new URL(page.url()).origin !== allowed) return ''
    const active = snapshot.controls.filter((c) => !c.disabled && c.actions.some((a) => a !== 'extract-text'))
    const missing = active.filter((c) => c.invalid || (c.required && c.checked === false))
    const unchecked = active.filter((c) => c.checked === false && !c.required && !c.invalid)
    const describe = (c) => c.selector.slice(0, 65) + (c.label ? '「' + c.label.slice(0, 32) + '」' : '')
    if (missing.length)
      return (
        '表单未通过校验，' +
        missing
          .map((c) => describe(c) + (c.checked === false ? '未勾选' : c.required ? '必填或格式不符' : '内容无效'))
          .join('，')
      ).slice(0, 240)
    if (unchecked.length) return ('当前尚未勾选的控件有 ' + unchecked.map(describe).join('、')).slice(0, 240)
    return active.length ? ('当前可用控件有 ' + active.map(describe).join('、')).slice(0, 240) : ''
  } catch {
    return ''
  } finally {
    clearTimeout(timer)
  }
}

/** A fresh local-only practice session. The caller owns it until close() or cancellation. */
export async function openExploration({ url, signal, headless = true }) {
  const start = await assertSandbox(url, signal)
  signal?.throwIfAborted()
  const { chromium } = await import('playwright')
  const browser = await launchChromium(chromium, { headless, timeout: 15000 })
  const startedAt = new Date().toISOString()
  const steps = []
  let closed,
    guard,
    latest,
    busy = false
  function close() {
    signal?.removeEventListener('abort', close)
    return (closed ??= browser.close().catch(() => {}))
  }
  signal?.addEventListener('abort', close, { once: true })
  try {
    signal?.throwIfAborted()
    const context = await browser.newContext({
      acceptDownloads: false,
      serviceWorkers: 'block',
      permissions: [],
      locale: 'zh-CN',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(4500)
    guard = await guardContext(context, start.origin)
    // Playwright's networkidle only describes the initial document. A SPA
    // can issue new requests after that event has fired.
    const active = new Set()
    let activity = 0
    page.on('request', (request) => {
      if (['fetch', 'xhr'].includes(request.resourceType())) active.add(request)
    })
    const finish = (request) => {
      if (active.delete(request)) activity = Date.now()
    }
    page.on('requestfinished', finish)
    page.on('requestfailed', finish)
    function check() {
      signal?.throwIfAborted()
      guard.check()
      if (closed || page.isClosed() || new URL(page.url()).origin !== start.origin) throw blocked()
    }
    async function observe() {
      check()
      await page.waitForLoadState('domcontentloaded')
      await page.waitForLoadState('networkidle', { timeout: 1400 }).catch(() => {})
      const until = Date.now() + 3200
      while (Date.now() < until && (active.size || Date.now() - activity < 120)) {
        await delay(50, undefined, { signal })
      }
      await page.locator('[aria-busy=true]:visible').first().waitFor({ state: 'hidden' })
      check()
      const current = new URL(page.url())
      const result = await page.evaluate(inspect)
      check()
      latest = { url: current.origin + current.pathname, ...result }
      return structuredClone(latest)
    }
    function append(step) {
      steps.push({ id: randomUUID(), timestamp: new Date().toISOString(), ...step })
    }
    function recording() {
      return {
        version: '1.0',
        name: '自动探索',
        startedAt,
        finishedAt: new Date().toISOString(),
        initialUrl: start.href,
        steps: structuredClone(steps),
      }
    }
    async function act(step) {
      check()
      if (busy || steps.length >= 120 || !step || typeof step !== 'object' || Array.isArray(step)) throw invalid()
      busy = true
      try {
        const { operation, value, locator } = step
        const key = step.selector ?? locator?.value
        if (
          step.url ||
          step.sensitive ||
          (locator && (locator.kind !== 'locator' || key !== locator.value || locator.options))
        )
          throw invalid()
        if (operation === 'wait' && !key) {
          if (!Number.isInteger(value) || value < 0 || value > 5000) throw invalid()
          await delay(value, undefined, { signal })
          append({ operation, value })
          return await observe()
        }
        const before = latest?.controls.find((c) => c.selector === key)
        if (!before) throw changed()
        const current = await page.evaluate(inspect, { extract: operation === 'extract-text' ? key : undefined })
        const control = current.controls.find((c) => c.selector === key)
        if (
          !control ||
          control.tag !== before.tag ||
          control.type !== before.type ||
          control.label !== before.label
        )
          throw changed()
        if (operation !== 'wait' && !control.actions.includes(operation)) throw invalid()
        const target = page.locator(key)
        if ((await target.count()) !== 1 || !(await target.isVisible())) throw changed()
        const saved = { operation, locator: { kind: 'locator', value: key } }
        check()
        switch (operation) {
          case 'fill':
            if (typeof value !== 'string' || value.length > 2048 || value === '[REDACTED]') throw invalid()
            await target.fill(value)
            saved.value = value
            break
          case 'check':
            if (value !== undefined && typeof value !== 'boolean') throw invalid()
            saved.value = value ?? true
            await target.setChecked(saved.value)
            break
          case 'select': {
            const option =
              control.options.find((o) => o.value === value) ?? control.options.find((o) => o.label === value)
            if (!option) throw invalid()
            await target.selectOption(option.value)
            saved.value = option.value
            break
          }
          case 'click':
            await target.click()
            break
          case 'wait':
            await target.waitFor({ state: 'visible' })
            break
          case 'extract-text':
            if (!current.extracted) throw changed()
            break
          default:
            throw invalid()
        }
        check()
        append(saved)
        activity = Date.now()
        const next = await observe()
        if (operation === 'extract-text') next.extracted = current.extracted
        return next
      } catch (error) {
        signal?.throwIfAborted()
        guard.check()
        if (String(error.code).startsWith('EXPLORATION_')) throw error
        throw problem('EXPLORATION_FAILED', '操作未完成，请核对当前页面和控件状态。')
      } finally {
        busy = false
      }
    }
    const response = await page.goto(start.href, { waitUntil: 'domcontentloaded', timeout: 13000 })
    if (!response?.ok()) throw problem('EXPLORATION_PAGE', '无法打开指定页面。')
    append({ operation: 'navigate', url: start.href })
    await observe()
    return { observe: () => observe(), act, recording, close }
  } catch (error) {
    await close()
    signal?.throwIfAborted()
    guard?.check()
    if (String(error.code).startsWith('EXPLORATION_')) throw error
    throw problem('EXPLORATION_PAGE', '无法在本机浏览器中打开此页面，请检查网址和 Chromium。')
  }
}
