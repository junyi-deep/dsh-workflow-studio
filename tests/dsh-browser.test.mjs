import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { access, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve, sep } from 'node:path'
import test from 'node:test'
import { createPlaywrightBrowserServices } from '../dsh/browser.js'
import { launchChromium } from '../dsh/chromium.js'

test('missing bundled Chromium falls back to installed channels without overriding explicit options', async () => {
  const launches = []
  const chromium = {
    async launch(options) {
      launches.push(options)
      if (!options.channel) throw new Error("Executable doesn't exist")
      if (launches.length === 2) throw new Error('distribution is not found')
      return 'launched'
    },
  }
  assert.equal(await launchChromium(chromium, { headless: false }), 'launched')
  assert.deepEqual(launches.map((o) => o.channel).slice(1).sort(), ['chrome', 'msedge'])
  assert.ok(launches.every((o) => o.headless === false))
  await assert.rejects(launchChromium(chromium, { executablePath: 'custom' }), /doesn't exist/)
  assert.equal(launches.length, 4)
  const missing = { launch: async () => { throw new Error("Executable doesn't exist") } }
  await assert.rejects(launchChromium(missing, {}), { code: 'BROWSER_NOT_INSTALLED' })
})

class FakeLocator {
  constructor(page, kind, value, options) {
    this.page = page
    this.kind = kind
    this.value = value
    this.options = options
  }

  async call(method, ...args) {
    this.page.driver.calls.push({ method, kind: this.kind, value: this.value, options: this.options, args })
    if (method === 'click' && this.page.driver.hangClicks) return new Promise(() => {})
    if (method === 'selectOption') return [String(args[0])]
    if (method === 'innerText') return 'real fake-driver text'
    if (method === 'evaluateAll') return [{ tag: 'button', text: 'Save', attributes: { id: 'save' } }]
    if (method === 'evaluate') return { scrolled: args[1] }
    return undefined
  }

  click(...args) {
    return this.call('click', ...args)
  }
  dblclick(...args) {
    return this.call('dblclick', ...args)
  }
  pressSequentially(...args) {
    return this.call('pressSequentially', ...args)
  }
  fill(...args) {
    return this.call('fill', ...args)
  }
  selectOption(...args) {
    return this.call('selectOption', ...args)
  }
  check(...args) {
    return this.call('check', ...args)
  }
  uncheck(...args) {
    return this.call('uncheck', ...args)
  }
  waitFor(...args) {
    return this.call('waitFor', ...args)
  }
  innerText(...args) {
    return this.call('innerText', ...args)
  }
  evaluateAll(...args) {
    return this.call('evaluateAll', ...args)
  }
  evaluate(...args) {
    return this.call('evaluate', ...args)
  }
  setInputFiles(...args) {
    return this.call('setInputFiles', ...args)
  }
}

class FakePage {
  constructor(context) {
    this.context = context
    this.driver = context.driver
    this.currentUrl = 'about:blank'
    this.listeners = new Map()
    this.closed = false
    this.mouse = {
      wheel: async (x, y) => {
        this.driver.calls.push({ method: 'wheel', args: [x, y] })
      },
    }
    this.download = {
      suggestedFilename: () => '../../report final.txt',
      url: () => 'https://example.test/report',
      saveAs: async (path) => {
        this.driver.calls.push({ method: 'saveAs', args: [path] })
        await writeFile(path, 'downloaded by fake driver')
      },
    }
  }

  on(event, listener) {
    this.listeners.set(event, listener)
  }
  url() {
    return this.currentUrl
  }
  locator(value, options) {
    return this.makeLocator('locator', value, options)
  }
  getByRole(value, options) {
    return this.makeLocator('getByRole', value, options)
  }
  getByText(value, options) {
    return this.makeLocator('getByText', value, options)
  }
  getByLabel(value, options) {
    return this.makeLocator('getByLabel', value, options)
  }
  getByPlaceholder(value, options) {
    return this.makeLocator('getByPlaceholder', value, options)
  }
  makeLocator(kind, value, options) {
    this.driver.calls.push({ method: 'locator', kind, value, options })
    return new FakeLocator(this, kind, value, options)
  }
  async goto(url, options) {
    this.driver.calls.push({ method: 'goto', args: [url, options] })
    this.currentUrl = url
    return { status: () => 200 }
  }
  async waitForTimeout(milliseconds) {
    this.driver.calls.push({ method: 'waitForTimeout', args: [milliseconds] })
  }
  async waitForEvent(event, options) {
    this.driver.calls.push({ method: 'waitForEvent', args: [event, options] })
    assert.equal(event, 'download')
    return this.download
  }
  async screenshot(options) {
    this.driver.calls.push({ method: 'screenshot', args: [options] })
    await writeFile(options.path, 'fake screenshot')
  }
  async evaluate(expression, argument) {
    this.driver.calls.push({ method: 'pageEvaluate', args: [expression, argument] })
    return { expression, argument, bigint: 1n, missing: undefined }
  }
  async close() {
    if (this.closed) return
    this.closed = true
    this.driver.calls.push({ method: 'pageClose' })
    this.listeners.get('close')?.()
  }
}

class FakeContext {
  constructor(browser) {
    this.browser = browser
    this.driver = browser.driver
    this.pages = []
    this.bindings = new Map()
    this.initScripts = []
    this.closed = false
  }
  async exposeBinding(name, handler) {
    this.bindings.set(name, handler)
  }
  async addInitScript(script, argument) {
    this.initScripts.push({ script, argument })
  }
  async newPage() {
    const page = new FakePage(this)
    this.pages.push(page)
    return page
  }
  async close() {
    this.closed = true
    for (const page of this.pages) await page.close()
    this.driver.calls.push({ method: 'contextClose' })
  }
}

class FakeBrowser {
  constructor(driver) {
    this.driver = driver
    this.contexts = []
    this.closed = false
    this.listeners = new Map()
  }
  on(event, listener) {
    this.listeners.set(event, listener)
  }
  async newContext(options) {
    this.driver.launchContextOptions.push(options)
    const context = new FakeContext(this)
    this.contexts.push(context)
    return context
  }
  async close() {
    this.closed = true
    this.driver.calls.push({ method: 'browserClose' })
  }
}

function createFakeDriver() {
  const driver = {
    calls: [],
    launches: [],
    launchContextOptions: [],
    browsers: [],
    hangClicks: false,
    chromium: {
      async launch(options) {
        driver.launches.push(options)
        const browser = new FakeBrowser(driver)
        driver.browsers.push(browser)
        return browser
      },
    },
  }
  return driver
}

function execute(sidecar, operation, input = {}, signal = new AbortController().signal) {
  return sidecar.adapter.execute({
    runId: 'run-test',
    nodeId: 'node-test',
    signal,
    input: { operation, sessionId: 'test', ...input },
  })
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(process.cwd(), `.tmp-dsh-browser-${randomUUID()}-`))
  t.after(async () => {
    await rm(directory, { recursive: true, force: true })
  })
  return directory
}

test('reports an unavailable backend and never fabricates execution', async () => {
  const sidecar = createPlaywrightBrowserServices({
    loadDriver: async () => {
      throw new Error('module not installed')
    },
  })
  const status = await sidecar.services.status()
  assert.equal(status.available, false)
  assert.match(status.reason, /module not installed/)
  await assert.rejects(execute(sidecar, 'open', { url: 'https://example.test' }), { code: 'BROWSER_UNAVAILABLE' })
  await assert.rejects(sidecar.services.start(), { code: 'BROWSER_UNAVAILABLE' })
  assert.equal((await sidecar.services.status()).sessions, 0)
})

test('dispatches real fake-driver operations with session and page ownership', async (t) => {
  const driver = createFakeDriver()
  const sidecar = createPlaywrightBrowserServices({ driver, dataDirectory: await temporaryDirectory(t) })
  t.after(() => sidecar.close())
  assert.deepEqual(await sidecar.services.status(), {
    available: true,
    reason: null,
    backend: 'playwright-chromium',
    sessions: 0,
  })

  const opened = await execute(sidecar, 'open', { url: 'https://example.test' })
  assert.equal(opened.status, 200)
  assert.ok(opened.pageId)
  assert.equal(driver.launches[0].headless, true)
  await execute(sidecar, 'navigate', { url: 'https://example.test/next' })
  await execute(sidecar, 'click', {
    locator: { kind: 'getByRole', value: 'button', options: { name: 'Save', exact: true } },
  })
  await execute(sidecar, 'double-click', { locator: { kind: 'getByText', value: 'Row' } })
  await execute(sidecar, 'type', { locator: { kind: 'getByPlaceholder', value: 'Search' }, value: 'abc' })
  await execute(sidecar, 'fill', { locator: { kind: 'getByLabel', value: 'Name' }, value: 'Junyi' })
  const selected = await execute(sidecar, 'select', { locator: { kind: 'locator', value: '#choice' }, value: 'b' })
  assert.deepEqual(selected.selected, ['b'])
  assert.equal(
    (await execute(sidecar, 'check', { locator: { kind: 'locator', value: '#enabled' }, value: false })).checked,
    false,
  )
  await execute(sidecar, 'wait', { value: 5 })
  await execute(sidecar, 'wait', { locator: { kind: 'locator', value: '#ready' }, options: { state: 'attached' } })
  assert.equal((await execute(sidecar, 'extract-text')).text, 'real fake-driver text')
  const extracted = await execute(sidecar, 'extract-elements', {
    locator: { kind: 'locator', value: 'button' },
    options: { attributes: ['id'], limit: 1 },
  })
  assert.equal(extracted.elements[0].attributes.id, 'save')
  await execute(sidecar, 'scroll', { value: { x: 2, y: 300 } })

  const second = await execute(sidecar, 'open', { url: 'https://example.test/second' })
  assert.notEqual(second.pageId, opened.pageId)
  assert.equal((await execute(sidecar, 'close-page')).pageId, second.pageId)
  assert.equal((await execute(sidecar, 'extract-text', { pageId: opened.pageId })).pageId, opened.pageId)
  assert.ok(driver.calls.some((call) => call.method === 'uncheck'))
  assert.ok(driver.calls.some((call) => call.method === 'wheel'))
  assert.doesNotThrow(() => JSON.stringify(extracted))
  await assert.rejects(execute(sidecar, 'close-page', { sessionId: 'missing' }), { code: 'BROWSER_SESSION_NOT_FOUND' })
})

test('allows only HTTP(S), gates evaluate, and returns serializable evaluation data', async (t) => {
  const driver = createFakeDriver()
  const blocked = createPlaywrightBrowserServices({ driver, dataDirectory: await temporaryDirectory(t) })
  t.after(() => blocked.close())
  await execute(blocked, 'open')
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'https://user:secret@example.test/']) {
    await assert.rejects(execute(blocked, 'navigate', { url }), { code: 'BROWSER_URL_BLOCKED' })
  }
  await assert.rejects(execute(blocked, 'evaluate', { value: '1 + 1' }), { code: 'BROWSER_EVALUATE_DISABLED' })
  assert.equal(
    driver.calls.some((call) => call.method === 'pageEvaluate'),
    false,
  )

  const enabled = createPlaywrightBrowserServices({
    driver: createFakeDriver(),
    allowEvaluate: true,
    dataDirectory: await temporaryDirectory(t),
  })
  t.after(() => enabled.close())
  await execute(enabled, 'open')
  const result = await execute(enabled, 'evaluate', { value: '1 + 1', options: { argument: { ok: true } } })
  assert.deepEqual(result.value.argument, { ok: true })
  assert.equal(result.value.bigint, '1')
  assert.equal(result.value.missing, null)
  assert.doesNotThrow(() => JSON.stringify(result))
})

test('honors abort signals and operation timeouts', async (t) => {
  const driver = createFakeDriver()
  const sidecar = createPlaywrightBrowserServices({
    driver,
    timeoutMs: 1000,
    dataDirectory: await temporaryDirectory(t),
  })
  t.after(() => sidecar.close())
  await execute(sidecar, 'open')
  driver.hangClicks = true
  const controller = new AbortController()
  const pending = execute(sidecar, 'click', { locator: { kind: 'locator', value: '#slow' } }, controller.signal)
  controller.abort(new Error('owner cancelled'))
  await assert.rejects(pending, /owner cancelled/)
  await assert.rejects(execute(sidecar, 'click', { locator: { kind: 'locator', value: '#slow' }, timeoutMs: 20 }), {
    code: 'BROWSER_TIMEOUT',
  })
})

test('confines screenshots, uploads and downloads, including symlink traversal', async (t) => {
  const dataDirectory = await temporaryDirectory(t)
  const outside = await temporaryDirectory(t)
  const driver = createFakeDriver()
  const sidecar = createPlaywrightBrowserServices({ driver, dataDirectory })
  t.after(() => sidecar.close())
  await execute(sidecar, 'open')

  await assert.rejects(execute(sidecar, 'screenshot', { options: { path: '../escape.png' } }), {
    code: 'PATH_TRAVERSAL_BLOCKED',
  })
  await symlink(outside, join(dataDirectory, 'outside-link'))
  await assert.rejects(execute(sidecar, 'screenshot', { options: { path: 'outside-link/nested/escape.png' } }), {
    code: 'PATH_TRAVERSAL_BLOCKED',
  })
  const screenshot = await execute(sidecar, 'screenshot', { value: { fullPage: true } })
  assert.ok(screenshot.path.startsWith(resolve(dataDirectory) + sep))
  assert.ok(!screenshot.path.includes(screenshot.sessionId))
  assert.equal(await readFile(screenshot.path, 'utf8'), 'fake screenshot')

  await writeFile(join(dataDirectory, 'upload.txt'), 'safe upload')
  const upload = await execute(sidecar, 'upload-file', {
    locator: { kind: 'locator', value: 'input[type=file]' },
    value: 'upload.txt',
  })
  assert.deepEqual(upload.files, [join(dataDirectory, 'upload.txt')])
  await assert.rejects(
    execute(sidecar, 'upload-file', {
      locator: { kind: 'locator', value: 'input[type=file]' },
      value: '../secret.txt',
    }),
    { code: 'PATH_TRAVERSAL_BLOCKED' },
  )
  await assert.rejects(
    execute(sidecar, 'upload-file', { locator: { kind: 'locator', value: 'input[type=file]' }, value: 'missing.txt' }),
    { code: 'BROWSER_FILE_NOT_FOUND' },
  )

  const download = await execute(sidecar, 'download-file', {
    locator: { kind: 'getByRole', value: 'link', options: { name: 'Download' } },
  })
  assert.ok(download.path.startsWith(resolve(dataDirectory) + sep))
  assert.ok(!download.path.includes(download.sessionId))
  assert.equal(download.path.endsWith('report_final.txt'), true)
  assert.equal(download.path.includes('..'), false)
  assert.equal(await readFile(download.path, 'utf8'), 'downloaded by fake driver')
})

test('blank recording does not add navigation or close commands and can continue an existing workflow', async (t) => {
  const driver = createFakeDriver()
  const sidecar = createPlaywrightBrowserServices({ driver })
  t.after(() => sidecar.close())
  const { sessionId, initialUrl } = await sidecar.services.start({ url: '' })
  assert.equal(initialUrl, null)
  assert.equal(
    driver.calls.some(({ method }) => method === 'goto'),
    false,
  )
  const { recording } = await sidecar.services.stop({ sessionId })
  assert.equal(Object.hasOwn(recording, 'initialUrl'), false)
  const step = {
    id: 'second',
    timestamp: recording.startedAt,
    operation: 'click',
    locator: { kind: 'locator', value: '#next' },
  }
  const generated = await sidecar.services.generate({ recording: { ...recording, steps: [step] } })
  assert.doesNotMatch(generated.script, /browser\.close|page\.close|page\.goto/)
  assert.deepEqual(generated.commands, [
    { operation: 'click', locator: step.locator, options: { recorderStepId: 'second' } },
  ])
})

test('only fill and type may carry a sensitive value in generation or replay', async (t) => {
  const driver = createFakeDriver()
  const sidecar = createPlaywrightBrowserServices({ driver })
  t.after(() => sidecar.close())
  const startedAt = new Date().toISOString()
  const step = {
    id: 's1',
    timestamp: startedAt,
    locator: { kind: 'locator', value: '#field' },
    sensitive: true,
    value: 'do-not-return-this',
  }
  for (const operation of ['select', 'check', 'click', 'wait', 'screenshot', 'fill', 'type']) {
    const recording = { version: '1.0', name: 'protected', startedAt, steps: [{ ...step, operation }] }
    if (['fill', 'type'].includes(operation)) {
      const result = await sidecar.services.generate({ recording })
      assert.equal(result.commands[0].options.replaySensitive, true)
      assert.doesNotMatch(JSON.stringify(result), /do-not-return-this/)
      continue
    }
    const invalid = (error) => {
      assert.equal(error.code, 'INVALID_SENSITIVE_OPERATION')
      assert.doesNotMatch(error.message, /do-not-return-this/)
      return true
    }
    await assert.rejects(sidecar.services.generate({ recording }), invalid)
    await assert.rejects(sidecar.services.replay({ steps: recording.steps }), invalid)
  }
  assert.equal(driver.launches.length, 0)
})

test('CDP refuses remote hosts, redirects and debugger endpoints on another port', async (t) => {
  const driver = createFakeDriver()
  const sidecar = createPlaywrightBrowserServices({ driver })
  t.after(() => sidecar.close())
  for (const cdpEndpoint of [
    'https://example.com:9222',
    'http://127.0.0.1:9222/private',
    'http://127.0.0.1:9222/?key=hidden',
    'ws://foo:bar@127.0.0.1:9222/devtools/browser/abcd',
    'ws://[::1]:9222/devtools/page/abcd',
    'file:///private',
  ])
    await assert.rejects(sidecar.services.start({ cdpEndpoint }), { code: 'INVALID_CDP_ENDPOINT' })
  let unexpected = 0
  const other = createServer((_req, res) => {
    unexpected++
    res.end()
  })
  await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve))
  t.after(() => other.close())
  let redirect = true
  const server = createServer((_req, res) => {
    const authority = '127.0.0.1:' + other.address().port
    if (redirect) res.writeHead(302, { location: 'http://' + authority + '/json/version' })
    res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://' + authority + '/devtools/browser/other' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const host = '127.0.0.1:' + server.address().port
  await assert.rejects(sidecar.services.start({ cdpEndpoint: 'http://' + host }), { code: 'CDP_UNAVAILABLE' })
  await assert.rejects(sidecar.services.start({ cdpEndpoint: 'ws://' + host + '/devtools/browser/test' }), {
    code: 'CDP_UNAVAILABLE',
  })
  redirect = false
  await assert.rejects(sidecar.services.start({ cdpEndpoint: 'http://' + host }), { code: 'CDP_UNAVAILABLE' })
  assert.equal(unexpected, 0)
  assert.equal(driver.launches.length, 0)
  assert.equal((await sidecar.services.status()).sessions, 0)
})

test('records actual binding events, redacts secrets, generates and stops cleanly', async (t) => {
  const driver = createFakeDriver()
  const sidecar = createPlaywrightBrowserServices({
    driver,
    recorderHeadless: true,
    dataDirectory: await temporaryDirectory(t),
  })
  t.after(() => sidecar.close())
  const started = await sidecar.services.start({ url: 'https://example.test/login' })
  assert.ok(started.sessionId)
  assert.equal(driver.launches[0].headless, true)
  const context = driver.browsers[0].contexts[0]
  assert.equal(context.bindings.size, 1)
  assert.equal(context.initScripts.length, 1)
  assert.equal(typeof context.initScripts[0].script, 'function')
  const page = context.pages[0]
  const binding = [...context.bindings.values()][0]
  const source = { page }
  assert.deepEqual(await binding(source, { kind: 'navigation', url: 'https://example.test/login' }), { recorded: true })
  await binding(source, {
    kind: 'interaction',
    operation: 'fill',
    url: page.url(),
    locator: { kind: 'getByLabel', value: 'Password', options: { exact: true } },
    value: 'do-not-persist',
    sensitive: true,
  })
  await binding(source, {
    kind: 'interaction',
    operation: 'fill',
    url: page.url(),
    locator: { kind: 'getByLabel', value: 'Username' },
    value: 'junyi',
    sensitive: false,
  })
  await binding(source, {
    kind: 'interaction',
    operation: 'click',
    url: page.url(),
    locator: { kind: 'getByRole', value: 'button', options: { name: 'Sign in' } },
  })
  const recorded = await sidecar.services.steps({ sessionId: started.sessionId })
  assert.equal(recorded.length, 4)
  assert.equal(recorded.find((step) => step.sensitive).value, '[REDACTED]')
  assert.equal(JSON.stringify(recorded).includes('do-not-persist'), false)

  const generated = await sidecar.services.generate({ sessionId: started.sessionId, prompt: 'Login flow' })
  assert.equal(generated.recording.name, 'Login flow')
  assert.match(generated.script, /pressSequentially|getByLabel|goto/)
  assert.equal(generated.script.includes('do-not-persist'), false)
  assert.equal(generated.commands.find((step) => step.options?.replaySensitive).value, '[REDACTED]')
  assert.equal(generated.recording.initialUrl, 'https://example.test/login')

  const stopped = await sidecar.services.stop({ sessionId: started.sessionId })
  assert.equal(stopped.stopped, true)
  assert.ok(stopped.recording.finishedAt)
  assert.equal(driver.browsers[0].closed, true)
  assert.equal(context.closed, true)
  assert.equal((await sidecar.services.status()).sessions, 0)
  await assert.rejects(sidecar.services.steps({ sessionId: started.sessionId }), { code: 'BROWSER_SESSION_NOT_FOUND' })
})

test('replays recorder commands and requires explicit replacements for secrets', async (t) => {
  const driver = createFakeDriver()
  const sidecar = createPlaywrightBrowserServices({
    driver,
    recorderHeadless: true,
    dataDirectory: await temporaryDirectory(t),
  })
  t.after(() => sidecar.close())
  const { sessionId } = await sidecar.services.start({ url: 'https://example.test/login' })
  const page = driver.browsers[0].contexts[0].pages[0]
  const binding = [...driver.browsers[0].contexts[0].bindings.values()][0]
  await binding(
    { page },
    {
      kind: 'interaction',
      operation: 'fill',
      url: page.url(),
      locator: { kind: 'getByLabel', value: 'Password' },
      value: 'never-store-me',
      sensitive: true,
    },
  )
  const generated = await sidecar.services.generate({ sessionId })
  await sidecar.services.stop({ sessionId })

  await assert.rejects(sidecar.services.replay({ steps: generated.commands }), { code: 'REPLAY_SECRET_REQUIRED' })
  const secretStep = generated.recording.steps.find((step) => step.sensitive)
  const replayed = await sidecar.services.replay({
    steps: generated.commands,
    input: { values: { [secretStep.id]: 'actual-replay-secret' } },
  })
  assert.equal(replayed.status, 'SUCCESS')
  assert.equal(replayed.stepsExecuted, generated.commands.length)
  const fill = driver.calls.findLast((call) => call.method === 'fill')
  assert.equal(fill.args[0], 'actual-replay-secret')
  assert.equal(JSON.stringify(replayed).includes('actual-replay-secret'), false)
})

test('close cleans every owned browser even when sessions were created by replay', async (t) => {
  const driver = createFakeDriver()
  const sidecar = createPlaywrightBrowserServices({ driver, dataDirectory: await temporaryDirectory(t) })
  const result = await sidecar.services.replay({ steps: [{ operation: 'navigate', url: 'https://example.test' }] })
  assert.equal(result.stepsExecuted, 1)
  assert.equal(driver.browsers.length, 1)
  await sidecar.close()
  assert.equal(driver.browsers[0].closed, true)
  assert.equal((await sidecar.services.status()).sessions, 0)
})

test('isolates default and named aliases by run, releasing only the completed run', async (t) => {
  const driver = createFakeDriver()
  const browser = createPlaywrightBrowserServices({ driver, dataDirectory: await temporaryDirectory(t) })
  t.after(() => browser.close())
  const open = (runId, sessionId) =>
    browser.adapter.execute({
      runId,
      nodeId: 'open',
      input: { operation: 'navigate', sessionId, url: 'https://example.test/' + runId },
      signal: new AbortController().signal,
    })
  const first = await open('first')
  const second = await open('second')
  assert.notEqual(first.sessionId, second.sessionId)
  assert.equal((await open('first')).pageId, first.pageId)
  assert.notEqual((await open('first', 'custom')).sessionId, (await open('second', 'custom')).sessionId)
  assert.equal((await browser.services.status()).sessions, 4)
  await browser.adapter.closeRun('first')
  assert.equal((await browser.services.status()).sessions, 2)
  assert.equal((await open('second')).pageId, second.pageId)
  await browser.adapter.closeRun('second')
  assert.equal((await browser.services.status()).sessions, 0)
  assert.ok(driver.browsers.every((item) => item.closed))
})

test('generates an edited recording after stop and releases failed replays without secret leaks', async (t) => {
  const driver = createFakeDriver()
  const browser = createPlaywrightBrowserServices({ driver, dataDirectory: await temporaryDirectory(t) })
  t.after(() => browser.close())
  const { sessionId } = await browser.services.start({ url: 'https://example.test/login?token=private-token' })
  const context = driver.browsers[0].contexts[0]
  const page = context.pages[0]
  const binding = [...context.bindings.values()][0]
  for (const operation of ['click', 'fill', 'fill'])
    await binding(
      { page },
      {
        kind: 'interaction',
        operation,
        url: page.url(),
        sensitive: true,
        locator: { kind: 'locator', value: '#password' },
        value: 'secret-typed-value',
      },
    )
  const { recording } = await browser.services.stop({ sessionId })
  assert.equal(recording.steps.length, 2)
  assert.ok(!recording.steps[0].sensitive)
  assert.ok(!Object.hasOwn(recording.steps[0], 'value'))
  recording.steps[0].locator.value = '#password2'
  const edited = await browser.services.generate({ recording })
  assert.match(edited.script, /#password2/)
  assert.doesNotMatch(JSON.stringify(edited), /private-token|secret-typed-value/)
  await assert.rejects(browser.services.replay({ steps: edited.commands }), { code: 'REPLAY_SECRET_REQUIRED' })
  assert.equal((await browser.services.status()).sessions, 0)
  await browser.services.replay({ steps: edited.commands, input: { values: { [recording.steps[1].id]: 'temporary' } } })
  assert.equal((await browser.services.status()).sessions, 0)
})

test('a failed browser close preserves the finished recording without a stale session', async (t) => {
  const driver = createFakeDriver()
  const browser = createPlaywrightBrowserServices({driver})
  t.after(()=>browser.close())
  const {sessionId}=await browser.services.start({url:'https://example.test/'})
  const context=driver.browsers[0].contexts[0]
  const record=[...context.bindings.values()][0]
  await record({page:context.pages[0]}, {kind:'navigation',url:'https://example.test/'})
  context.close=async()=>{throw new Error('internal cleanup details')}
  const result=await browser.services.stop({sessionId})
  assert.equal(result.stopped,true)
  assert.equal(result.cleanupWarning,true)
  assert.equal(result.recording.steps.length,1)
  assert.ok(result.recording.finishedAt)
  assert.doesNotMatch(JSON.stringify(result),/internal cleanup details/)
  assert.equal((await browser.services.status()).sessions,0)
  assert.equal(driver.browsers[0].closed,true)
})
