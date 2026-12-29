import { randomUUID } from 'node:crypto'
import { assertSandbox, guardContext, failureContext } from './exploration.js'
import { once } from 'node:events'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { get as getHttp } from 'node:http'
import { get as getHttps } from 'node:https'
import { basename, dirname, resolve, sep } from 'node:path'
import WebSocket from 'ws'
import {
  generatePlaywrightScript,
  recordingToBrowserCommands,
  resolveRecordingCommand,
  maskBrowserSecrets,
} from '@dsh-workflow/core'
import { normalizeRecordingUrl, recordingInputPaths } from '@dsh-workflow/shared'

const REDACTED = '[REDACTED]'
const OPERATIONS = new Set([
  'open',
  'navigate',
  'click',
  'double-click',
  'type',
  'fill',
  'select',
  'check',
  'wait',
  'screenshot',
  'extract-text',
  'extract-elements',
  'evaluate',
  'scroll',
  'upload-file',
  'download-file',
  'close-page',
])
const LOCATOR_KINDS = new Set(['getByRole', 'getByText', 'getByLabel', 'locator', 'getByPlaceholder'])
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SENSITIVE_FIELD =
  /(pass(word)?|secret|token|api[-_\s]?key|authorization|cookie|credential|private[-_\s]?key|one[-_\s]?time[-_\s]?code|密码|口令|密钥|验证码|令牌)/i

export class BrowserSidecarError extends Error {
  constructor(message, code = 'BROWSER_ERROR', details) {
    super(message)
    this.name = 'BrowserSidecarError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function objectOption(value, name) {
  if (value === undefined) return {}
  if (!plainObject(value)) throw new BrowserSidecarError(`${name} must be an object`, 'INVALID_BROWSER_COMMAND')
  return value
}

function checkedId(value, fallback, name) {
  const id = value ?? fallback
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    throw new BrowserSidecarError(
      `${name} must contain only letters, numbers, dots, underscores or dashes`,
      'INVALID_BROWSER_ID',
    )
  }
  return id
}

function httpUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) {
    throw new BrowserSidecarError('An HTTP(S) URL is required', 'INVALID_BROWSER_URL')
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new BrowserSidecarError('Invalid browser URL', 'INVALID_BROWSER_URL')
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new BrowserSidecarError('Only HTTP(S) browser URLs are allowed', 'BROWSER_URL_BLOCKED')
  }
  if (parsed.username || parsed.password) {
    throw new BrowserSidecarError('Credentials in browser URLs are not allowed', 'BROWSER_URL_BLOCKED')
  }
  return parsed.href
}

function visibleUrl(value) {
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

// Restrict discovery and the actual debugger connection to the same local port.
// Never forward a discovery request to an arbitrary path or follow redirects.
function localDebuggerAddress(value) {
  const invalid = () => new BrowserSidecarError('Invalid local browser endpoint', 'INVALID_CDP_ENDPOINT')
  if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value)) throw invalid()
  const endpoint = new URL(value)
  if (endpoint.hostname === 'localhost') endpoint.hostname = '127.0.0.1'
  if (
    !['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !endpoint.port
  )
    throw invalid()
  if (['http:', 'https:'].includes(endpoint.protocol)) {
    if (!['/', '/json/version', '/json/version/'].includes(endpoint.pathname)) throw invalid()
    endpoint.pathname = '/json/version'
  } else if (
    !['ws:', 'wss:'].includes(endpoint.protocol) ||
    !/^\/devtools\/browser\/[a-zA-Z0-9._-]+$/.test(endpoint.pathname)
  )
    throw invalid()
  return endpoint
}

async function debuggerSocket(endpoint, timeout) {
  if (endpoint.protocol.startsWith('ws')) return endpoint
  const get = endpoint.protocol === 'https:' ? getHttps : getHttp
  const response = await new Promise((resolve, reject) => {
    get(endpoint, { agent: false, signal: AbortSignal.timeout(timeout) }, resolve).on('error', reject)
  })
  try {
    if (response.statusCode !== 200) throw new Error('CDP discovery unavailable')
    let body = ''
    for await (const chunk of response) {
      body += chunk
      if (body.length > 65_536) throw new Error('Unexpected CDP response')
    }
    const target = localDebuggerAddress(JSON.parse(body).webSocketDebuggerUrl)
    if (target.host !== endpoint.host || target.protocol !== endpoint.protocol.replace('http', 'ws'))
      throw new Error('CDP address mismatch')
    return target
  } finally {
    response.destroy()
  }
}

async function attachBrowser(driver, address, timeout) {
  const endpoint = localDebuggerAddress(address)
  let socket
  try {
    // Playwright's URL transport follows redirects. Supply our own local-only
    // socket so neither HTTP discovery nor the WS handshake can leave loopback.
    socket = new WebSocket(await debuggerSocket(endpoint, timeout), {
      followRedirects: false,
      handshakeTimeout: timeout,
    })
    const transport = {
      send: (message) => socket.send(JSON.stringify(message)),
      close: () => socket.terminate(),
    }
    socket.on('error', () => socket.terminate())
    socket.on('close', () => transport.onclose?.())
    socket.on('message', (data) => {
      try {
        transport.onmessage?.(JSON.parse(data.toString()))
      } catch {
        socket.terminate()
      }
    })
    await once(socket, 'open')
    return await driver.chromium.connectOverCDP(transport, { noDefaults: true, timeout })
  } catch {
    socket?.terminate()
    throw new BrowserSidecarError('Could not attach to the local browser', 'CDP_UNAVAILABLE')
  }
}

function abortReason(signal) {
  return signal?.reason ?? new BrowserSidecarError('Browser operation was aborted', 'BROWSER_ABORTED')
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortReason(signal)
}

/** Playwright cannot reliably undo a click or interrupt every protocol call. The
 * race stops waiting and reports cancellation, but an already dispatched remote
 * side effect may still finish. Callers must treat timed-out actions as unknown. */
async function controlled(action, signal, timeoutMs) {
  throwIfAborted(signal)
  let timer
  let listener
  const cancellation = new Promise((_, reject) => {
    timer = setTimeout(
      () =>
        reject(new BrowserSidecarError(`Browser operation timed out after ${timeoutMs} ms`, 'BROWSER_TIMEOUT')),
      timeoutMs,
    )
    timer.unref?.()
    if (signal) {
      listener = () => reject(abortReason(signal))
      signal.addEventListener('abort', listener, { once: true })
    }
  })
  try {
    return await Promise.race([Promise.resolve().then(action), cancellation])
  } finally {
    clearTimeout(timer)
    if (signal && listener) signal.removeEventListener('abort', listener)
  }
}

function serializable(value) {
  if (value === undefined) return null
  const seen = new WeakSet()
  function visit(item) {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item
    if (typeof item === 'number') return Number.isFinite(item) ? item : null
    if (typeof item === 'bigint') return item.toString()
    if (typeof item === 'undefined' || typeof item === 'function' || typeof item === 'symbol') return null
    if (item instanceof Error)
      return { name: item.name, message: item.message, ...(item.code ? { code: item.code } : {}) }
    if (item instanceof Date) return item.toISOString()
    if (typeof item !== 'object') return String(item)
    if (seen.has(item))
      throw new BrowserSidecarError(
        'Browser returned a circular, non-serializable value',
        'BROWSER_RESULT_NOT_SERIALIZABLE',
      )
    seen.add(item)
    const result = Array.isArray(item)
      ? item.map(visit)
      : Object.fromEntries(Object.entries(item).map(([key, child]) => [key, visit(child)]))
    seen.delete(item)
    return result
  }
  return visit(value)
}

function timeoutFor(input, options) {
  const timeout = input.timeoutMs ?? options.timeoutMs ?? 30_000
  const maximum = options.maxTimeoutMs ?? 120_000
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > maximum) {
    throw new BrowserSidecarError(`timeoutMs must be between 1 and ${maximum}`, 'INVALID_BROWSER_TIMEOUT')
  }
  return Math.floor(timeout)
}

function locatorOptions(kind, options) {
  const source = objectOption(options, 'locator.options')
  const allowed =
    kind === 'getByRole'
      ? ['name', 'exact', 'checked', 'disabled', 'expanded', 'includeHidden', 'level', 'pressed', 'selected']
      : kind === 'locator'
        ? ['hasText', 'hasNotText', 'visible']
        : ['exact']
  return Object.fromEntries(
    allowed.filter((key) => source[key] !== undefined).map((key) => [key, serializable(source[key])]),
  )
}

function makeLocator(page, descriptor) {
  if (
    !plainObject(descriptor) ||
    !LOCATOR_KINDS.has(descriptor.kind) ||
    typeof descriptor.value !== 'string' ||
    !descriptor.value ||
    descriptor.value.length > 4096
  ) {
    throw new BrowserSidecarError(
      'A supported locator kind and non-empty value are required',
      'INVALID_BROWSER_LOCATOR',
    )
  }
  return page[descriptor.kind](descriptor.value, locatorOptions(descriptor.kind, descriptor.options))
}

function requiredLocator(page, input) {
  if (!input.locator)
    throw new BrowserSidecarError(`${input.operation} requires a locator`, 'INVALID_BROWSER_COMMAND')
  return makeLocator(page, input.locator)
}

function stringValue(value, name = 'value') {
  if (typeof value !== 'string')
    throw new BrowserSidecarError(`${name} must be a string`, 'INVALID_BROWSER_COMMAND')
  if (value.length > 1_000_000)
    throw new BrowserSidecarError(`${name} exceeds the 1 MB limit`, 'INVALID_BROWSER_COMMAND')
  return value
}

function pick(source, keys) {
  return Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]))
}

function pathContained(base, candidate) {
  return candidate === base || candidate.startsWith(`${base}${sep}`)
}

/** Every browser file read/write is rooted at dataDirectory. Absolute paths are
 * accepted only when they remain inside that root. Existing symlinks are
 * resolved before I/O; as with most filesystem APIs, a hostile concurrent
 * symlink swap cannot be fully eliminated without OS-level sandboxing. */
async function confinedPath(baseDirectory, requested, forWrite) {
  if (typeof requested !== 'string' || !requested || requested.length > 4096 || requested.includes('\0')) {
    throw new BrowserSidecarError('A non-empty artifact path is required', 'INVALID_ARTIFACT_PATH')
  }
  const base = resolve(baseDirectory)
  await mkdir(base, { recursive: true })
  const baseReal = await realpath(base)
  const candidate = resolve(base, requested)
  if (!pathContained(base, candidate)) {
    throw new BrowserSidecarError('Path escapes the browser data directory', 'PATH_TRAVERSAL_BLOCKED')
  }
  if (!forWrite) {
    let existing
    try {
      existing = await realpath(candidate)
    } catch {
      throw new BrowserSidecarError(`Browser artifact does not exist: ${requested}`, 'BROWSER_FILE_NOT_FOUND')
    }
    if (!pathContained(baseReal, existing)) {
      throw new BrowserSidecarError(
        'Path traverses a symlink outside the browser data directory',
        'PATH_TRAVERSAL_BLOCKED',
      )
    }
    return existing
  }
  let ancestor = dirname(candidate)
  while (true) {
    try {
      await lstat(ancestor)
      break
    } catch {
      const parent = dirname(ancestor)
      if (parent === ancestor || !pathContained(base, ancestor)) {
        throw new BrowserSidecarError('Artifact parent cannot be resolved safely', 'PATH_TRAVERSAL_BLOCKED')
      }
      ancestor = parent
    }
  }
  const ancestorReal = await realpath(ancestor)
  if (!pathContained(baseReal, ancestorReal)) {
    throw new BrowserSidecarError(
      'Path traverses a symlink outside the browser data directory',
      'PATH_TRAVERSAL_BLOCKED',
    )
  }
  await mkdir(dirname(candidate), { recursive: true })
  const parentReal = await realpath(dirname(candidate))
  if (!pathContained(baseReal, parentReal)) {
    throw new BrowserSidecarError(
      'Path traverses a symlink outside the browser data directory',
      'PATH_TRAVERSAL_BLOCKED',
    )
  }
  try {
    const existing = await realpath(candidate)
    if (!pathContained(baseReal, existing)) {
      throw new BrowserSidecarError(
        'Path traverses a symlink outside the browser data directory',
        'PATH_TRAVERSAL_BLOCKED',
      )
    }
  } catch (error) {
    if (error instanceof BrowserSidecarError) throw error
    // A new output file is expected not to exist yet.
  }
  return candidate
}

function recorderInitScript({ bindingName, sensitivePattern }) {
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
    if (labels[0]) return { kind: 'getByLabel', value: labels[0], options: { exact: true } }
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
  const navigation = () => {
    if (location.href === lastUrl || !/^https?:$/.test(location.protocol)) return
    lastUrl = location.href
    send({ kind: 'navigation', operation: 'navigate', url: location.href })
  }
  navigation()
  addEventListener('popstate', navigation, listen)
  addEventListener('hashchange', navigation, listen)
  const undo = []
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method]
    const wrapped = function (...args) {
      const result = original.apply(this, args)
      if (!controller.signal.aborted) navigation()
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

/**
 * Independent Playwright sidecar. It does not register or emulate ctx.browserUse.
 *
 * Security/side effects: launching a browser executes local Chromium and browsing
 * can mutate remote services. HTTP(S), including loopback/private hosts, is
 * deliberately supported, so transport authentication remains the caller's job.
 * Arbitrary page evaluation is disabled unless allowEvaluate === true. Screenshots,
 * downloads and upload reads are confined to dataDirectory. Recorded secrets are
 * never retained. Workflow session names are scoped to one run unless the
 * operator explicitly grants sharing for a named session.
 */
export function createPlaywrightBrowserServices(options = {}) {
  const dataDirectory = resolve(options.dataDirectory ?? resolve(process.cwd(), '.data', 'browser-artifacts'))
  const sessions = new Map()
  const pendingSessions = new Map()
  const runSessions = new Map()
  // Consecutive scripts can share a page. Keep redaction scoped to that
  // session, including later extraction and errors after the login script.
  const sessionSecrets = new WeakMap()
  const shared = new Set(options.sharedSessionIds ?? [])

  function resolveRunSession(runId, alias) {
    if (options.allowRecorderControl && sessions.get(alias)?.recorder) return alias
    if (alias !== 'default' && shared.has(alias)) return alias
    if (!runSessions.has(runId)) runSessions.set(runId, new Map())
    const aliases = runSessions.get(runId)
    if (!aliases.has(alias)) aliases.set(alias, randomUUID())
    return aliases.get(alias)
  }

  async function closeRun(runId) {
    const ids = Array.from(runSessions.get(runId)?.values() ?? [])
    runSessions.delete(runId)
    await Promise.allSettled(ids.map((id) => pendingSessions.get(id)))
    await Promise.all(ids.map((id) => (sessions.has(id) ? closeSession(sessions.get(id)) : undefined)))
  }

  let injectedDriver = options.driver
  let driverPromise
  let unavailableReason

  async function loadDriver() {
    if (injectedDriver) return injectedDriver
    if (options.loadDriver) return options.loadDriver()
    // Optional runtime dependency: importing this module never installs Playwright.
    return import('playwright')
  }

  async function getDriver() {
    if (injectedDriver) return injectedDriver
    if (!driverPromise) {
      driverPromise = Promise.resolve()
        .then(loadDriver)
        .then((driver) => {
          if (!driver?.chromium || typeof driver.chromium.launch !== 'function') {
            throw new BrowserSidecarError(
              'The loaded Playwright driver has no Chromium launcher',
              'BROWSER_UNAVAILABLE',
            )
          }
          injectedDriver = driver
          unavailableReason = undefined
          return driver
        })
        .catch((error) => {
          unavailableReason = `Playwright is unavailable: ${errorMessage(error)}`
          throw new BrowserSidecarError(unavailableReason, 'BROWSER_UNAVAILABLE')
        })
    }
    return driverPromise
  }

  async function status() {
    try {
      await getDriver()
      return { available: true, reason: null, backend: 'playwright-chromium', sessions: sessions.size }
    } catch (error) {
      return {
        available: false,
        reason: unavailableReason ?? errorMessage(error),
        backend: 'playwright-chromium',
        sessions: sessions.size,
      }
    }
  }

  async function closeSession(session) {
    sessions.delete(session.id)
    if (session.recorder) {
      // Flush the final debounced input and undo in-page hooks while the binding
      // is still alive. The user may already have navigated or closed the tab.
      await Promise.allSettled(
        [...session.pages.values()].map(({ page }) =>
          controlled(
            () => page.evaluate((name) => window[name + '_stop']?.(), session.recorder.bindingName),
            undefined,
            1500,
          ),
        ),
      )
      session.recorder.finishedAt = new Date().toISOString()
    }
    if (session.attached) {
      for (const resource of session.resources.reverse())
        await controlled(() => resource.dispose(), undefined, 1500).catch(() => {})
      session.pages.clear()
      // connectOverCDP's close only disconnects our transport. Never close the
      // borrowed default context, the selected page, or any other user tab.
      await session.browser.close()
      return
    }
    let firstError
    for (const entry of [...session.pages.values()].reverse()) {
      try {
        await entry.page.close()
      } catch (error) {
        firstError ??= error
      }
    }
    session.pages.clear()
    try {
      await session.context.close()
    } catch (error) {
      firstError ??= error
    }
    try {
      await session.browser.close()
    } catch (error) {
      firstError ??= error
    }
    if (firstError)
      throw new BrowserSidecarError(
        `Failed to close browser session cleanly: ${errorMessage(firstError)}`,
        'BROWSER_CLOSE_FAILED',
      )
  }

  function bindingHandler(session, source, payload) {
    const recorder = session.recorder
    if (!recorder || recorder.finishedAt || !plainObject(payload))
      return { recorded: false, reason: 'Recorder is not active' }
    if (recorder.steps.length >= (options.maxRecordingSteps ?? 5000)) {
      return { recorded: false, reason: 'Recording step limit reached' }
    }
    const entry = [...session.pages.values()].find((candidate) => candidate.page === source.page)
    if (!entry) return { recorded: false, reason: 'Unknown page' }
    if (payload.kind === 'navigation') {
      let url
      try {
        url = visibleUrl(httpUrl(payload.url))
      } catch {
        return { recorded: false, reason: 'Unsupported navigation URL' }
      }
      const previous = recorder.steps.at(-1)
      if (previous?.operation === 'navigate' && previous.url === url) return { recorded: true, duplicate: true }
      const network = entry.navigationResponses.get(url)
      entry.navigationResponses.delete(url)
      recorder.steps.push({
        id: randomUUID(),
        operation: 'navigate',
        timestamp: new Date().toISOString(),
        url,
        ...(network ? { network } : {}),
      })
      return { recorded: true }
    }
    if (
      payload.kind !== 'interaction' ||
      !['click', 'double-click', 'fill', 'select', 'check'].includes(payload.operation)
    ) {
      return { recorded: false, reason: 'Unsupported recorder event' }
    }
    let locator
    try {
      // Validate before persisting data supplied by a potentially hostile page.
      makeLocator(entry.page, payload.locator)
      locator = serializable(payload.locator)
    } catch {
      return { recorded: false, reason: 'Invalid recorder locator' }
    }
    const isSensitive =
      payload.operation === 'fill' && (payload.sensitive === true || SENSITIVE_FIELD.test(locator.value))
    let value = ['click', 'double-click'].includes(payload.operation) ? undefined : serializable(payload.value)
    if (typeof value === 'string' && value.length > 10_000) value = value.slice(0, 10_000)
    if (isSensitive) value = REDACTED
    let url
    try {
      url = visibleUrl(httpUrl(payload.url ?? entry.page.url()))
    } catch {
      url = undefined
    }
    const previous = recorder.steps.at(-1)
    if (previous && JSON.stringify(previous.locator) === JSON.stringify(locator)) {
      if (previous.operation === 'click' && payload.operation === 'double-click') recorder.steps.pop()
      if (previous.operation === 'fill' && payload.operation === 'fill') recorder.steps.pop()
    }
    recorder.steps.push({
      id: randomUUID(),
      operation: payload.operation,
      timestamp: new Date().toISOString(),
      ...(url ? { url } : {}),
      locator,
      ...(value !== undefined ? { value } : {}),
      ...(isSensitive ? { sensitive: true } : {}),
    })
    return { recorded: true }
  }

  async function createSession(sessionId, signal, recording = false, cdpEndpoint, sandbox) {
    const driver = await getDriver()
    const timeout = options.timeoutMs ?? 30_000
    let browser
    let context
    try {
      throwIfAborted(signal)
      if (cdpEndpoint) {
        browser = await attachBrowser(driver, cdpEndpoint, Math.min(timeout, 10_000))
        context = browser.contexts()[0]
        if (!context) throw new BrowserSidecarError('No browser context available', 'CDP_UNAVAILABLE')
      } else {
        const launch = driver.chromium.launch({
          headless: recording ? (options.recorderHeadless ?? false) : (options.headless ?? true),
          ...objectOption(options.launchOptions, 'launchOptions'),
        })
        try {
          browser = await controlled(() => launch, signal, timeout)
        } catch (error) {
          // A launch can finish after the caller is cancelled. Close that process too.
          void launch.then((late) => late.close()).catch(() => {})
          throw error
        }
        context = await controlled(
          () =>
            browser.newContext({
              acceptDownloads: true,
              ...objectOption(options.contextOptions, 'contextOptions'),
              ...(sandbox
                ? { acceptDownloads: false, serviceWorkers: 'block', permissions: [], locale: 'zh-CN' }
                : {}),
            }),
          signal,
          timeout,
        )
      }
      const session = {
        id: sessionId,
        // Session IDs are redacted in persisted outputs, including inside
        // filenames. Use an unrelated ID so artifacts remain addressable.
        artifactId: randomUUID(),
        sandbox,
        browser,
        context,
        attached: Boolean(cdpEndpoint),
        resources: [],
        pages: new Map(),
        activePageId: undefined,
        createdAt: new Date().toISOString(),
        recorder: recording
          ? {
              version: '1.0',
              name: `Browser recording ${sessionId}`,
              startedAt: new Date().toISOString(),
              steps: [],
              bindingName: `__dshRecord_${randomUUID().replaceAll('-', '')}`,
            }
          : undefined,
      }
      sessions.set(sessionId, session)
      browser.on?.('disconnected', () => {
        if (session.recorder) session.recorder.finishedAt ??= new Date().toISOString()
        else sessions.delete(sessionId)
      })
      if (recording && !cdpEndpoint) await listenForSteps(session, context)
      return session
    } catch (error) {
      sessions.delete(sessionId)
      try {
        if (!cdpEndpoint) await context?.close()
      } catch {
        /* Preserve the launch/setup error. */
      }
      try {
        await browser?.close()
      } catch {
        /* Preserve the launch/setup error. */
      }
      throw error
    }
  }

  async function listenForSteps(session, target) {
    const { bindingName } = session.recorder
    const timeout = options.timeoutMs ?? 30_000
    const handler = (source, payload) => bindingHandler(session, source, payload)
    session.resources.push(await controlled(() => target.exposeBinding(bindingName, handler), undefined, timeout))
    session.resources.push(
      await controlled(
        () => target.addInitScript(recorderInitScript, { bindingName, sensitivePattern: SENSITIVE_FIELD.source }),
        undefined,
        timeout,
      ),
    )
  }

  async function ensureSession(sessionId, signal, sandbox) {
    const existing = sessions.get(sessionId)
    if (existing) return existing
    if (pendingSessions.has(sessionId))
      return controlled(() => pendingSessions.get(sessionId), signal, options.timeoutMs ?? 30_000)
    const pending = createSession(sessionId, signal, false, undefined, sandbox).finally(() =>
      pendingSessions.delete(sessionId),
    )
    pendingSessions.set(sessionId, pending)
    return controlled(() => pending, signal, options.timeoutMs ?? 30_000)
  }

  function existingSession(sessionId) {
    const session = sessions.get(sessionId)
    if (!session)
      throw new BrowserSidecarError(`Unknown browser session: ${sessionId}`, 'BROWSER_SESSION_NOT_FOUND')
    return session
  }

  async function newPage(session, signal, timeoutMs) {
    const page = await controlled(() => session.context.newPage(), signal, timeoutMs)
    if (session.sandbox) session.guard = await guardContext(session.context, session.sandbox)
    return trackPage(session, page)
  }

  function trackPage(session, page) {
    const entry = { id: randomUUID(), page, navigationResponses: new Map() }
    session.pages.set(entry.id, entry)
    session.activePageId = entry.id
    page.on?.('close', () => {
      session.pages.delete(entry.id)
      if (session.activePageId === entry.id) session.activePageId = [...session.pages.keys()].at(-1)
    })
    page.on?.('response', (response) => {
      const request = response.request()
      if (!session.recorder || session.recorder.finishedAt || !request.isNavigationRequest()) return
      if (typeof request.frame === 'function' && request.frame() !== page.mainFrame()) return
      const url = visibleUrl(response.url())
      const network = {
        method: request.method(),
        url,
        status: response.status(),
        resourceType: request.resourceType(),
      }
      // A main document response precedes its injected navigation binding.
      if (entry.navigationResponses.size >= 16)
        entry.navigationResponses.delete(entry.navigationResponses.keys().next().value)
      entry.navigationResponses.set(url, network)
    })
    return entry
  }

  function currentPage(session, pageId) {
    const id = pageId ?? session.activePageId
    const entry = session.pages.get(id)
    if (!entry)
      throw new BrowserSidecarError(`Unknown or closed browser page: ${id ?? '(none)'}`, 'BROWSER_PAGE_NOT_FOUND')
    return entry
  }

  function result(session, entry, operation, details = {}, url) {
    let currentUrl = url
    if (currentUrl === undefined) {
      try {
        currentUrl = entry.page.url()
      } catch {
        currentUrl = null
      }
    }
    const payload = { url: visibleUrl(currentUrl), ...details }
    const secrets = sessionSecrets.get(session)
    return serializable({
      sessionId: session.id,
      pageId: entry.id,
      operation,
      ...(secrets ? maskBrowserSecrets(payload, secrets) : payload),
    })
  }

  async function execute(request) {
    try {
      return await perform(request)
    } catch (error) {
      // Capture validation feedback while the failed document is still live.
      // Never inspect an ordinary browser, an attached CDP session or a new origin.
      const id = runSessions.get(request?.runId)?.get(request?.input?.sessionId ?? 'default')
      const session = sessions.get(id)
      const page = session?.pages.get(session.activePageId)?.page
      const secrets = sessionSecrets.get(session)
      if (secrets && error instanceof Error) error.message = maskBrowserSecrets(error.message, secrets)
      if (session?.sandbox && page && !request.signal?.aborted) {
        session.guard?.check()
        const detail = await failureContext(page, session.sandbox)
        if (detail) {
          const text = secrets ? maskBrowserSecrets(detail, secrets) : detail
          throw new BrowserSidecarError(text + '。' + error.message, error.code ?? 'BROWSER_STEP_FAILED')
        }
      }
      throw error
    }
  }

  async function perform(request) {
    const input = request?.input
    if (!plainObject(input) || !OPERATIONS.has(input.operation)) {
      throw new BrowserSidecarError('A supported browser operation is required', 'INVALID_BROWSER_COMMAND')
    }
    const commandOptions = objectOption(input.options, 'options')
    const automatic = /^studio-auto-[0-9a-f-]{36}$/.test(input.sessionId ?? '')
    const timeoutMs = Math.min(timeoutFor(input, options), automatic ? 8500 : Infinity)
    const signal = request.signal
    throwIfAborted(signal)
    const sessionId = resolveRunSession(request.runId, checkedId(input.sessionId, 'default', 'sessionId'))
    if (input.pageId !== undefined) checkedId(input.pageId, undefined, 'pageId')

    if (
      automatic &&
      !['navigate', 'click', 'check', 'fill', 'select', 'wait', 'extract-text', 'screenshot'].includes(
        input.operation,
      )
    )
      throw new BrowserSidecarError('自主录制仅允许受限操作。', 'EXPLORATION_ACTION')
    if (input.operation === 'open') {
      const url = input.url === undefined ? undefined : httpUrl(input.url)
      const session = await ensureSession(sessionId, signal)
      const entry = await newPage(session, signal, timeoutMs)
      let response
      if (url)
        response = await controlled(
          () => entry.page.goto(url, { timeout: timeoutMs, ...pick(commandOptions, ['waitUntil', 'referer']) }),
          signal,
          timeoutMs,
        )
      return result(session, entry, 'open', { status: response?.status?.() ?? null })
    }
    if (input.operation === 'navigate') {
      const url = httpUrl(input.url ?? input.value)
      const sandbox = automatic ? (await assertSandbox(url, signal)).origin : undefined
      const session = await ensureSession(sessionId, signal, sandbox)
      if (automatic && session.sandbox !== sandbox)
        throw new BrowserSidecarError('本次执行不允许更换站点。', 'EXPLORATION_BLOCKED')
      const entry =
        session.pages.size && input.pageId === undefined
          ? currentPage(session)
          : input.pageId
            ? currentPage(session, input.pageId)
            : await newPage(session, signal, timeoutMs)
      const response = await controlled(
        () => entry.page.goto(url, { timeout: timeoutMs, ...pick(commandOptions, ['waitUntil', 'referer']) }),
        signal,
        timeoutMs,
      )
      return result(session, entry, 'navigate', { status: response?.status?.() ?? null }, url)
    }

    const session = existingSession(sessionId)
    session.guard?.check()
    const entry = currentPage(session, input.pageId)
    const page = entry.page
    if (
      commandOptions.replaySensitive &&
      ['fill', 'type'].includes(input.operation) &&
      typeof input.value === 'string'
    ) {
      if (!sessionSecrets.has(session)) sessionSecrets.set(session, new Set())
      sessionSecrets.get(session).add(input.value)
    }
    switch (input.operation) {
      case 'click':
      case 'double-click': {
        const locator = requiredLocator(page, input)
        const method = input.operation === 'click' ? 'click' : 'dblclick'
        await controlled(
          () =>
            locator[method]({
              timeout: timeoutMs,
              ...pick(commandOptions, ['button', 'force', 'position', 'modifiers']),
            }),
          signal,
          timeoutMs,
        )
        return result(session, entry, input.operation)
      }
      case 'type': {
        const locator = requiredLocator(page, input)
        const text = stringValue(input.value)
        await controlled(
          () => locator.pressSequentially(text, { timeout: timeoutMs, ...pick(commandOptions, ['delay']) }),
          signal,
          timeoutMs,
        )
        return result(session, entry, 'type')
      }
      case 'fill': {
        const locator = requiredLocator(page, input)
        const value = stringValue(input.value)
        await controlled(
          () => locator.fill(value, { timeout: timeoutMs, ...pick(commandOptions, ['force']) }),
          signal,
          timeoutMs,
        )
        return result(session, entry, 'fill')
      }
      case 'select': {
        const locator = requiredLocator(page, input)
        const selected = await controlled(
          () =>
            locator.selectOption(serializable(input.value), {
              timeout: timeoutMs,
              ...pick(commandOptions, ['force']),
            }),
          signal,
          timeoutMs,
        )
        return result(session, entry, 'select', { selected })
      }
      case 'check': {
        const locator = requiredLocator(page, input)
        const checked = input.value !== false
        await controlled(
          () =>
            locator[checked ? 'check' : 'uncheck']({
              timeout: timeoutMs,
              ...pick(commandOptions, ['force', 'position']),
            }),
          signal,
          timeoutMs,
        )
        return result(session, entry, 'check', { checked })
      }
      case 'wait': {
        if (input.locator) {
          const locator = makeLocator(page, input.locator)
          const state = commandOptions.state ?? 'visible'
          await controlled(() => locator.waitFor({ timeout: timeoutMs, state }), signal, timeoutMs)
          return result(session, entry, 'wait', { state })
        }
        const milliseconds = Number(input.value ?? 0)
        if (!Number.isFinite(milliseconds) || milliseconds < 0 || milliseconds > timeoutMs) {
          throw new BrowserSidecarError(
            'wait value must be a non-negative duration no greater than timeoutMs',
            'INVALID_BROWSER_COMMAND',
          )
        }
        await controlled(() => page.waitForTimeout(milliseconds), signal, timeoutMs)
        return result(session, entry, 'wait', { milliseconds })
      }
      case 'screenshot': {
        const valueOptions = plainObject(input.value) ? input.value : {}
        const requested =
          commandOptions.path ??
          valueOptions.path ??
          (typeof input.value === 'string' ? input.value : undefined) ??
          `screenshots/${session.artifactId}/${Date.now()}-${randomUUID()}.png`
        const path = await confinedPath(dataDirectory, requested, true)
        const screenshotOptions = {
          path,
          timeout: timeoutMs,
          ...pick({ ...valueOptions, ...commandOptions }, [
            'fullPage',
            'type',
            'quality',
            'animations',
            'caret',
            'omitBackground',
            'scale',
          ]),
        }
        await controlled(() => page.screenshot(screenshotOptions), signal, timeoutMs)
        return result(session, entry, 'screenshot', { path })
      }
      case 'extract-text': {
        const target = input.locator ? makeLocator(page, input.locator) : page.locator('body')
        const text = await controlled(() => target.innerText({ timeout: timeoutMs }), signal, timeoutMs)
        return result(session, entry, 'extract-text', { text })
      }
      case 'extract-elements': {
        const locator = requiredLocator(page, input)
        const limit = commandOptions.limit ?? 20
        if (!Number.isInteger(limit) || limit < 1 || limit > 100)
          throw new BrowserSidecarError(
            'extract-elements limit must be an integer from 1 to 100',
            'INVALID_BROWSER_COMMAND',
          )
        const attributes = commandOptions.attributes ?? []
        if (
          !Array.isArray(attributes) ||
          attributes.length > 20 ||
          attributes.some((name) => typeof name !== 'string' || !/^[A-Za-z_:][A-Za-z0-9_:.-]{0,99}$/.test(name))
        ) {
          throw new BrowserSidecarError(
            'extract-elements attributes must contain at most 20 valid attribute names',
            'INVALID_BROWSER_COMMAND',
          )
        }
        const elements = await controlled(
          () =>
            locator.evaluateAll(
              (nodes, config) =>
                nodes.slice(0, config.limit).map((node) => ({
                  tag: node.tagName.toLowerCase(),
                  text: (node.innerText ?? node.textContent ?? '').trim().slice(0, 10000),
                  attributes: Object.fromEntries(config.attributes.map((name) => [name, node.getAttribute(name)])),
                })),
              { limit, attributes },
            ),
          signal,
          timeoutMs,
        )
        return result(session, entry, 'extract-elements', { elements })
      }
      case 'evaluate': {
        if (options.allowEvaluate !== true)
          throw new BrowserSidecarError(
            'evaluate is disabled; set allowEvaluate=true explicitly to enable arbitrary page code',
            'BROWSER_EVALUATE_DISABLED',
          )
        const expression = stringValue(input.value ?? commandOptions.expression, 'evaluate expression')
        const argument = serializable(commandOptions.argument)
        const locator = input.locator ? makeLocator(page, input.locator) : undefined
        // Playwright treats a string as a page expression and ignores the
        // argument. Keep function source in the page, then call its JSHandle
        // with the serializable argument and, when selected, the target node.
        const value = await controlled(
          async () => {
            if (!locator && !expression.includes('=>') && !/^\s*\(?\s*(?:async\s+)?function\b/.test(expression))
              return page.evaluate(expression, argument)
            const source = /^\s*(?:async\s+)?function\b/.test(expression)
              ? '(' + expression.trim().replace(/;$/, '') + ')'
              : expression
            const handle = await page.evaluateHandle(source)
            try {
              if (locator)
                return await locator.evaluate(
                  (node, { fn, arg }) => (typeof fn === 'function' ? fn(node, arg) : fn),
                  { fn: handle, arg: argument },
                  { timeout: timeoutMs },
                )
              return await handle.evaluate((fn, arg) => (typeof fn === 'function' ? fn(arg) : fn), argument)
            } finally {
              await handle.dispose()
            }
          },
          signal,
          timeoutMs,
        )
        return result(session, entry, 'evaluate', { value: serializable(value) })
      }
      case 'scroll': {
        const coordinates = plainObject(input.value) ? input.value : commandOptions
        const x = Number(coordinates.x ?? 0)
        const y = Number(typeof input.value === 'number' ? input.value : (coordinates.y ?? 0))
        if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1_000_000 || Math.abs(y) > 1_000_000) {
          throw new BrowserSidecarError(
            'scroll coordinates must be finite and at most 1000000',
            'INVALID_BROWSER_COMMAND',
          )
        }
        if (input.locator) {
          const locator = makeLocator(page, input.locator)
          await controlled(
            () => locator.evaluate((node, delta) => node.scrollBy(delta.x, delta.y), { x, y }),
            signal,
            timeoutMs,
          )
        } else {
          await controlled(() => page.mouse.wheel(x, y), signal, timeoutMs)
        }
        return result(session, entry, 'scroll', { x, y })
      }
      case 'upload-file': {
        const locator = requiredLocator(page, input)
        const requested = commandOptions.files ?? commandOptions.path ?? input.value
        const files = Array.isArray(requested) ? requested : [requested]
        if (!files.length || files.length > 20)
          throw new BrowserSidecarError('upload-file requires between 1 and 20 files', 'INVALID_BROWSER_COMMAND')
        const paths = []
        for (const file of files) paths.push(await confinedPath(dataDirectory, file, false))
        await controlled(
          () => locator.setInputFiles(Array.isArray(requested) ? paths : paths[0], { timeout: timeoutMs }),
          signal,
          timeoutMs,
        )
        return result(session, entry, 'upload-file', { files: paths })
      }
      case 'download-file': {
        const locator = requiredLocator(page, input)
        const downloadPromise = page.waitForEvent('download', { timeout: timeoutMs })
        const [download] = await controlled(
          () => Promise.all([downloadPromise, locator.click({ timeout: timeoutMs })]),
          signal,
          timeoutMs,
        )
        const suggested = download.suggestedFilename()
        const fallback = `downloads/${session.artifactId}/${basename(suggested).replace(/[^A-Za-z0-9._-]/g, '_') || `${randomUUID()}.download`}`
        const requested =
          commandOptions.path ?? (plainObject(input.value) ? input.value.path : input.value) ?? fallback
        const path = await confinedPath(dataDirectory, requested, true)
        await controlled(() => download.saveAs(path), signal, timeoutMs)
        return result(session, entry, 'download-file', {
          path,
          suggestedFilename: suggested,
          downloadUrl: visibleUrl(download.url()),
        })
      }
      case 'close-page': {
        const url = page.url()
        await controlled(() => page.close(), signal, timeoutMs)
        session.pages.delete(entry.id)
        if (session.activePageId === entry.id) session.activePageId = [...session.pages.keys()].at(-1)
        return result(session, entry, 'close-page', { closed: true }, url)
      }
      default:
        throw new BrowserSidecarError(
          `Unsupported browser operation: ${input.operation}`,
          'INVALID_BROWSER_COMMAND',
        )
    }
  }

  async function start(input = {}) {
    await getDriver()
    const url = input.url === undefined || input.url === '' ? undefined : httpUrl(input.url)
    const sessionId = randomUUID()
    let session
    try {
      const timeout = options.timeoutMs ?? 30_000
      session = await createSession(sessionId, undefined, true, input.cdpEndpoint)
      let entry
      if (session.attached && !url) {
        // Only use a foreground web tab. Never collect events from background
        // tabs, extension pages, or local files.
        for (const page of session.context.pages()) {
          if (page.url() !== 'about:blank' && !/^https?:\/\//i.test(page.url())) continue
          const visible = await controlled(() => page.evaluate(() => !document.hidden), undefined, 1000).catch(
            () => false,
          )
          if (visible) {
            entry = trackPage(session, page)
            break
          }
        }
      }
      entry ??= await newPage(session, undefined, timeout)
      const initialUrl =
        url ?? (session.attached && /^https?:\/\//i.test(entry.page.url()) ? entry.page.url() : undefined)
      if (initialUrl) session.recorder.initialUrl = visibleUrl(initialUrl)
      if (session.attached) {
        await listenForSteps(session, entry.page)
        if (!url)
          await controlled(
            () =>
              entry.page.evaluate(recorderInitScript, {
                bindingName: session.recorder.bindingName,
                sensitivePattern: SENSITIVE_FIELD.source,
              }),
            undefined,
            timeout,
          )
      }
      let response
      if (url)
        response = await controlled(
          () => entry.page.goto(url, { timeout: options.timeoutMs ?? 30_000 }),
          undefined,
          options.timeoutMs ?? 30_000,
        )
      return {
        ...result(session, entry, 'open', { status: response?.status?.() ?? null, recording: true }, url),
        initialUrl: session.recorder.initialUrl ?? null,
        ...(session.attached ? { attached: true } : {}),
      }
    } catch (error) {
      if (session && sessions.has(sessionId)) await closeSession(session).catch(() => {})
      throw error
    }
  }

  async function stop({ sessionId }) {
    const id = checkedId(sessionId, undefined, 'sessionId')
    const session = existingSession(id)
    const wasRecording = Boolean(session.recorder)
    await closeSession(session)
    const recording = wasRecording ? serializable({ ...session.recorder, bindingName: undefined }) : null
    if (recording) delete recording.bindingName
    return { sessionId: id, stopped: true, ...(recording ? { recording } : {}) }
  }

  async function steps({ sessionId }) {
    const session = existingSession(checkedId(sessionId, undefined, 'sessionId'))
    if (!session.recorder) throw new BrowserSidecarError('This session is not recording', 'BROWSER_NOT_RECORDING')
    return serializable(session.recorder.steps)
  }

  function commandsForRecording(recording) {
    // A credential can replace a text entry only. Reject unsupported markers
    // before returning a recording, generating a script or dispatching replay.
    for (const step of recording.steps) {
      if (step?.sensitive && !['fill', 'type'].includes(step.operation))
        throw new BrowserSidecarError(
          'Sensitive input is supported only for fill and type steps',
          'INVALID_SENSITIVE_OPERATION',
        )
    }
    const commands = recordingToBrowserCommands(recording).map((command, index) => ({
      ...command,
      options: {
        ...command.options,
        recorderStepId: recording.steps[index].id,
        ...(recording.steps[index].sensitive && ['fill', 'type'].includes(command.operation)
          ? { replaySensitive: true }
          : {}),
      },
    }))
    if (
      recording.initialUrl &&
      !(commands[0]?.operation === 'navigate' && commands[0]?.url === recording.initialUrl)
    ) {
      commands.unshift({ operation: 'navigate', url: recording.initialUrl })
    }
    return commands
  }

  async function generate({ sessionId, prompt, recording: edited } = {}) {
    const source = edited ?? existingSession(checkedId(sessionId, undefined, 'sessionId')).recorder
    if (!source) throw new BrowserSidecarError('This session is not recording', 'BROWSER_NOT_RECORDING')
    const recording = serializable(source)
    delete recording.bindingName
    const invalid = () => new BrowserSidecarError('Invalid recording or duplicate step', 'INVALID_RECORDING')
    if (
      recording.version !== '1.0' ||
      !Array.isArray(recording.steps) ||
      recording.steps.length > (options.maxRecordingSteps ?? 5000)
    )
      throw invalid()
    const sanitize = (value) => visibleUrl(httpUrl(value))
    if (recording.initialUrl) recording.initialUrl = normalizeRecordingUrl(recording.initialUrl, sanitize)
    const ids = new Set()
    for (const step of recording.steps) {
      if (!plainObject(step) || !step.id || ids.has(step.id) || !OPERATIONS.has(step.operation)) throw invalid()
      ids.add(step.id)
      if (step.locator && (!LOCATOR_KINDS.has(step.locator.kind) || !step.locator.value)) throw invalid()
      if (step.url) step.url = normalizeRecordingUrl(step.url, sanitize)
      if (step.network?.url) step.network.url = visibleUrl(httpUrl(step.network.url))
      if (step.operation === 'navigate' && !step.url) throw invalid()
      if (
        ['fill', 'type'].includes(step.operation) &&
        (step.sensitive || step.value === REDACTED || SENSITIVE_FIELD.test(step.locator?.value))
      ) {
        step.sensitive = true
        step.value = REDACTED
      }
    }
    if (typeof prompt === 'string' && prompt.trim()) recording.name = prompt.trim().slice(0, 200)
    // This is deterministic script generation, not an AI/generated-success claim.
    return {
      recording,
      steps: serializable(recording.steps),
      commands: serializable(commandsForRecording(recording)),
      script: generatePlaywrightScript(recording),
    }
  }

  function replayCommands(source, session) {
    if (source === undefined) {
      if (!session?.recorder)
        throw new BrowserSidecarError('Replay requires steps or an active recording session', 'INVALID_REPLAY')
      return commandsForRecording(serializable(session.recorder))
    }
    if (Array.isArray(source)) {
      if (source.length > (options.maxRecordingSteps ?? 5000))
        throw new BrowserSidecarError('Replay step limit exceeded', 'INVALID_REPLAY')
      const recorderSteps = source.some(
        (step) =>
          plainObject(step) &&
          (step.timestamp !== undefined || step.id !== undefined || step.sensitive !== undefined),
      )
      if (recorderSteps) {
        return commandsForRecording({
          version: '1.0',
          name: 'Replay',
          startedAt: new Date().toISOString(),
          steps: serializable(source),
        })
      }
      return serializable(source)
    }
    if (plainObject(source) && source.version === '1.0' && Array.isArray(source.steps)) {
      return commandsForRecording(serializable(source))
    }
    throw new BrowserSidecarError(
      'Replay steps must be recorder steps, commands, or a version 1.0 recording',
      'INVALID_REPLAY',
    )
  }

  function replaySecret(input, command, index) {
    const stepId = command.options?.recorderStepId ?? String(index)
    const values = plainObject(input?.values) ? input.values : plainObject(input) ? input : {}
    if (Object.hasOwn(values, stepId)) return values[stepId]
    if (typeof input === 'string') return input
    throw new BrowserSidecarError(
      `Replay requires a secret value for recorder step ${stepId}`,
      'REPLAY_SECRET_REQUIRED',
      { stepId },
    )
  }

  async function replay({ sessionId, steps: source, input: replayInput } = {}) {
    await getDriver()
    const existing = sessionId ? existingSession(checkedId(sessionId, undefined, 'sessionId')) : undefined
    const commands = replayCommands(source, existing)
    if (!commands.every((command) => plainObject(command) && OPERATIONS.has(command.operation))) {
      throw new BrowserSidecarError('Replay contains an unsupported operation', 'INVALID_REPLAY')
    }
    // Replay parameters and private replacements live only in this request.
    // Resolve the entire set before dispatching the first browser action.
    const input =
      plainObject(replayInput?.values) && Object.hasOwn(replayInput, 'scriptInput')
        ? replayInput.scriptInput
        : replayInput
    const secrets = new Set()
    recordingInputPaths(commands)
    const prepared = commands.map((original, index) => {
      if (
        ['fill', 'type'].includes(original.operation) &&
        (original.options?.replaySensitive ||
          original.value === REDACTED ||
          SENSITIVE_FIELD.test(original.locator?.value))
      ) {
        const value = replaySecret(replayInput, original, index)
        if (typeof value !== 'string' || !value)
          throw new BrowserSidecarError('Missing secret', 'REPLAY_SECRET_REQUIRED')
        secrets.add(value)
        return { ...original, value }
      }
      return resolveRecordingCommand(original, input)
    })
    const replayId = randomUUID()
    const replaySessionId = `replay-${randomUUID()}`
    const results = []
    try {
      for (let index = 0; index < prepared.length; index += 1) {
        const original = prepared[index]
        const command = { ...original, sessionId: replaySessionId, pageId: undefined }
        results.push(
          await execute({
            runId: replayId,
            nodeId: original.options?.recorderStepId ?? `replay-${index}`,
            signal: new AbortController().signal,
            input: command,
          }),
        )
      }
      return {
        replayId,
        sessionId: replaySessionId,
        status: 'SUCCESS',
        stepsExecuted: results.length,
        results: maskBrowserSecrets(serializable(results), secrets),
      }
    } catch (cause) {
      const error =
        cause instanceof Error ? cause : new BrowserSidecarError(errorMessage(cause), 'BROWSER_REPLAY_FAILED')
      error.replayId = replayId
      error.results = maskBrowserSecrets(serializable(results), secrets)
      if (secrets.size) error.message = maskBrowserSecrets(error.message, secrets)
      throw error
    } finally {
      await closeRun(replayId)
    }
  }

  // Only inspect an explicitly selected recording page or a URL supplied by
  // the user. No model-produced navigation, typing or clicking occurs here.
  async function observe({ sessionId, url, signal }, consume) {
    const runId = randomUUID()
    try {
      let entry
      if (sessionId) {
        const session = existingSession(checkedId(sessionId, undefined, 'sessionId'))
        if (!session.recorder) throw new BrowserSidecarError('Recording required', 'BROWSER_NOT_RECORDING')
        entry = currentPage(session)
      } else {
        const result = await execute({
          runId,
          nodeId: 'observe',
          input: { operation: 'navigate', url: httpUrl(url), timeoutMs: 12000 },
          signal,
        })
        const session = existingSession(resolveRunSession(runId, 'default'))
        entry = currentPage(session, result.pageId)
      }
      const { page } = entry
      const address = httpUrl(page.url())
      const controls = await controlled(
        () =>
          page.evaluate(() => {
            const trim = (s) => s?.trim().replace(/\s+/g, ' ').slice(0, 72)
            const tags =
              'a[href],button,input,select,textarea,[role=button],[role=link],[role=tab],h1,h2,h3,table,[data-testid]'
            const found = []
            for (const el of document.querySelectorAll(tags)) {
              if (found.length >= 60) break
              if (
                !el.getClientRects().length ||
                el.closest('[hidden],[aria-hidden=true],[contenteditable]') ||
                getComputedStyle(el).visibility === 'hidden'
              )
                continue
              const tag = el.localName
              const type = el.getAttribute('type')
              const privateField =
                type === 'password' ||
                /secret|token|password|one-time-code|cc-number|密码|验证码/i.test(
                  [el.id, el.getAttribute('name'), el.getAttribute('autocomplete')].join(' '),
                )
              const label = trim(
                el.getAttribute('aria-label') ||
                  el.labels?.[0]?.textContent ||
                  el.getAttribute('placeholder') ||
                  (['button', 'a', 'h1', 'h2', 'h3'].includes(tag) ? el.textContent : ''),
              )
              const testId = el.getAttribute('data-testid')
              const locator =
                el.id && el.id.length < 80
                  ? { kind: 'locator', value: '#' + CSS.escape(el.id) }
                  : testId && testId.length < 80
                    ? { kind: 'locator', value: '[data-testid="' + CSS.escape(testId) + '"]' }
                    : el.getAttribute('name')
                      ? { kind: 'locator', value: tag + '[name="' + CSS.escape(el.getAttribute('name')) + '"]' }
                      : !label
                        ? null
                        : el.getAttribute('placeholder') === label
                          ? { kind: 'getByPlaceholder', value: label }
                          : el.labels?.length
                            ? { kind: 'getByLabel', value: label }
                            : { kind: 'getByText', value: label, options: { exact: true } }
              if (locator) found.push({ tag, type, label, locator, privateField })
            }
            return found
          }),
        signal,
        3000,
      )
      const outline = { url: visibleUrl(address), controls }
      async function check(steps) {
        const missing = []
        let checked = 0,
          deferred = 0,
          afterAction = false
        for (const [i, step] of steps.entries()) {
          throwIfAborted(signal)
          if (step.operation === 'navigate') afterAction = visibleUrl(step.url) !== outline.url
          if (step.locator) {
            if (afterAction || checked >= 30) {
              deferred++
              continue
            }
            checked++
            if (page.url() !== address) throw new BrowserSidecarError('Page changed', 'PAGE_CHANGED')
            const count = await controlled(() => makeLocator(page, step.locator).count(), signal, 1200).catch(
              () => 0,
            )
            if (count !== 1 && !(step.operation === 'extract-elements' && count > 0)) missing.push(i + 1)
          }
          if (['click', 'double-click', 'select', 'check', 'fill', 'type'].includes(step.operation))
            afterAction = true
        }
        return { checked, missing, deferred }
      }
      return await consume({ outline, check })
    } finally {
      if (!sessionId) await closeRun(runId)
    }
  }

  const adapter = { execute, closeRun, allowEvaluate: options.allowEvaluate === true }
  const services = { status, start, stop, steps, generate, replay, observe }
  return {
    adapter,
    services,
    async close() {
      // Include launches still in flight so application shutdown cannot orphan them.
      await Promise.allSettled([...pendingSessions.values()])
      runSessions.clear()
      const all = [...sessions.values()]
      const outcomes = await Promise.allSettled(all.map(closeSession))
      const failure = outcomes.find((outcome) => outcome.status === 'rejected')
      if (failure) throw failure.reason
    },
  }
}
