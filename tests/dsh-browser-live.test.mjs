import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchCdpFixture } from './fixtures/cdp-browser.mjs'
import { createPlaywrightBrowserServices } from '../dsh/browser.js'
import { chromium } from 'playwright'
import { installGuestRecorder, recorderInitScript, SENSITIVE_FIELD, visibleUrl } from '../dsh/recorder-script.js'
import { guestAction, guestActionSource } from '../dsh/guest-action.js'
import { describeSelection, pageControls, readPage } from '../app/src/lib/recording-page.ts'

test(
  'desktop actions address recorded controls and annotations omit form data',
  {
    skip: process.env.DSH_TEST_LIVE_BROWSER !== '1',
    timeout: 30_000,
  },
  async () => {
    const browser = await chromium.launch({ channel: process.env.DSH_TEST_CDP_CHANNEL })
    try {
      const page = await browser.newPage()
      await page.setContent(`<label>Order <input></label><input type="password" placeholder="private hint">
      <button onclick="document.querySelector('output').innerText='done'">Submit order</button><output></output>`)
      const action = (operation, locator, value) => page.evaluate(guestAction, { operation, locator, value })
      const order = { kind: 'getByLabel', value: 'Order', options: { exact: true } }
      await action('fill', order, 'test-reference')
      await action('type', order, '-2')
      await action('fill', { kind: 'getByPlaceholder', value: 'private hint' }, 'dummy-password')
      assert.equal(await page.getByLabel('Order').inputValue(), 'test-reference-2')
      const hints = await page.evaluate(describeSelection, { x: 0, y: 0, w: 1, h: 1 })
      assert.match(hints.join(' '), /Submit order/)
      assert.doesNotMatch(hints.join(' '), /dummy-password|test-reference|private hint/)
      assert.equal(await page.locator('output').innerText(), '')
      await action('click', { kind: 'getByRole', value: 'button', options: { name: 'Submit order', exact: true } })
      assert.deepEqual(await action('extract-text', { kind: 'locator', value: 'output' }), { text: 'done' })
      assert.equal((await action('wait', { kind: 'getByText', value: 'later' })).pending, true)
    } finally {
      await browser.close()
    }
  },
)

test(
  'recorded inputs survive changing IDs and lost labels, never ambiguous or sensitive targets',
  {
    skip: process.env.DSH_TEST_LIVE_BROWSER !== '1',
    timeout: 30_000,
  },
  async () => {
    const browser = await chromium.launch({ channel: process.env.DSH_TEST_CDP_CHANNEL })
    try {
      const page = await browser.newPage()
      await page.setContent(
        '<main><label>商品编号<input id="v1" placeholder="编号" value="PRIVATE"></label><input type="password" placeholder="PRIVATE"><input autocomplete="one-time-code" placeholder="PRIVATE"><button>确认付款</button><span hidden>PRIVATE</span></main>',
      )
      const controls = await page.evaluate(pageControls, page.url())
      assert.equal(controls.length, 2)
      assert.equal(controls[1].confirm, true)
      assert.doesNotMatch(JSON.stringify([controls, await page.evaluate(readPage, page.url())]), /PRIVATE/)
      const action = { operation: 'fill', locator: controls[0].locator, value: 'sku' }
      await page.setContent('<input id="v2" placeholder="编号">')
      await page.evaluate(guestActionSource(action))
      assert.equal(await page.locator('input').inputValue(), 'sku')
      await page.setContent('<input placeholder="编号"><input placeholder="编号">')
      assert.ok((await page.evaluate(guestActionSource(action))).error)
      await page.setContent('<input type=password placeholder="编号">')
      assert.ok((await page.evaluate(guestActionSource(action))).pending)
      await page.setContent('<main><output>查询中</output></main>')
      const extract = {
        operation: 'extract-text',
        locator: { kind: 'locator', value: 'main' },
        options: { recorderStepId: 'test' },
      }
      assert.ok((await page.evaluate(guestActionSource(extract))).pending)
      await page.locator('output').evaluate((el) => (el.textContent = '87'))
      assert.equal((await page.evaluate(guestActionSource(extract))).text, '87')
    } finally {
      await browser.close()
    }
  },
)

test(
  'desktop guest returns interactions without logging input and flushes pending masked fields',
  { skip: process.env.DSH_TEST_LIVE_BROWSER !== '1', timeout: 30_000 },
  async () => {
    const browser = await chromium.launch({ channel: process.env.DSH_TEST_CDP_CHANNEL })
    try {
      const page = await browser.newPage()
      const logs = []
      page.on('console', (event) => logs.push(event.text()))
      await page.route('https://studio.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<label>Ref<input></label><input type="password"><button onclick="history.pushState({}, \'\', \'/next\')">Next</button>',
        }),
      )
      const options = { bindingName: '__guest', sensitivePattern: SENSITIVE_FIELD.source }
      const install = '(' + installGuestRecorder + ')(' + recorderInitScript + ',' + JSON.stringify(options) + ')'
      await page.goto('https://studio.test/?token=private')
      await page.evaluate(install)
      const [opened] = await page.evaluate('window.__guest_read(false)')
      assert.equal(visibleUrl(opened.url), 'https://studio.test/?token=%5BREDACTED%5D')
      const interaction = page.evaluate('window.__guest_read(false)')
      await page.getByLabel('Ref').fill('test-reference')
      await page.getByRole('button').click()
      const batch = await interaction
      if (batch.at(-1)?.operation !== 'navigate')
        batch.push(...(await page.evaluate('window.__guest_read(false)')))
      assert.equal(batch.find((event) => event.operation === 'fill').value, 'test-reference')
      assert.equal(batch.at(-2).operation, 'click')
      assert.equal(batch.at(-1).url, 'https://studio.test/next')
      assert.equal(batch.at(-1).afterAction, true)
      await page.locator('[type=password]').fill('dummy-test-value')
      const waiting = page.evaluate('window.__guest_read(false)')
      const last = await page.evaluate('window.__guest_read(true)')
      const all = [...(await waiting), ...last]
      assert.equal(all.at(-1).value, '[REDACTED]')
      assert.equal(all.at(-1).sensitive, true)
      assert.doesNotMatch(logs.join('\n'), /test-reference|dummy-test-value|token=private/)
      assert.equal(await page.evaluate('typeof window.__guest_stop'), 'undefined')
    } finally {
      await browser.close()
    }
  },
)

// Opt-in because it launches the actual locally installed Chromium binary.
test(
  'real Chromium records, generates, replays and closes a local workflow',
  { skip: process.env.DSH_TEST_LIVE_BROWSER !== '1', timeout: 30_000 },
  async () => {
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(
        '<!doctype html><title>DSH Recorder Test</title><label>Release <input id="release"></label><button id="save" onclick="document.querySelector(\'#result\').textContent=document.querySelector(\'#release\').value">Save</button><output id="result"></output>',
      )
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${server.address().port}/`
    const dataDirectory = await mkdtemp(join(tmpdir(), 'dsh-live-browser-'))
    const browser = createPlaywrightBrowserServices({
      recorderHeadless: true,
      headless: true,
      allowRecorderControl: true,
      dataDirectory,
    })
    let sessionId
    try {
      assert.equal((await browser.services.status()).available, true)
      const started = await browser.services.start({ url })
      sessionId = started.sessionId
      const signal = new AbortController().signal
      const execute = (input) =>
        browser.adapter.execute({
          runId: 'live-recording',
          nodeId: input.operation,
          signal,
          input: { sessionId, pageId: started.pageId, ...input },
        })
      await execute({
        operation: 'fill',
        locator: { kind: 'getByLabel', value: 'Release', options: { exact: true } },
        value: 'v1.2.3',
      })
      await execute({
        operation: 'click',
        locator: { kind: 'getByRole', value: 'button', options: { name: 'Save', exact: true } },
      })
      await new Promise((resolve) => setTimeout(resolve, 400))
      const steps = await browser.services.steps({ sessionId })
      assert.ok(steps.some((step) => step.operation === 'fill' && step.value === 'v1.2.3'))
      assert.ok(steps.some((step) => step.operation === 'click'))
      const generated = await browser.services.generate({ sessionId, prompt: 'Local release form test' })
      assert.ok(generated.script.includes("import { chromium } from 'playwright'"))
      assert.equal(steps.find((step) => step.operation === 'navigate')?.network?.status, 200)
      const replay = await browser.services.replay({
        steps: [
          ...generated.commands,
          { operation: 'extract-text', locator: { kind: 'locator', value: '#result' } },
        ],
      })
      assert.equal(replay.status, 'SUCCESS')
      assert.ok(replay.stepsExecuted >= 2)
      const output = replay.results.at(-1)
      assert.equal((await browser.services.status()).sessions, 1)
      assert.equal(output.text, 'v1.2.3')
    } finally {
      await browser.close()
      await rm(dataDirectory, { recursive: true, force: true })
      await new Promise((resolve) => server.close(resolve))
    }
  },
)

test(
  'CDP records only the selected local tab and detaches without closing the browser',
  // Includes full Chromium startup, two CDP connections and profile shutdown.
  // Each operation still has its own five-second deadline.
  { skip: process.env.DSH_TEST_LIVE_BROWSER !== '1', timeout: 90_000 },
  async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(
        "<label>Order<input></label><button onclick=\"history.pushState({}, '', '/review')\">Review</button>",
      )
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const profile = await mkdtemp(join(tmpdir(), 'studio-cdp-'))
    const recorder = createPlaywrightBrowserServices({ recorderHeadless: true, timeoutMs: 5000 })
    let context
    try {
      // Chromium chooses the loopback port and tells us through the disposable
      // profile. Never probe an existing user's browser or a fixed port.
      const fixture = await launchCdpFixture(profile)
      context = fixture.context
      const { port, path } = fixture
      const page = context.pages()[0]
      await page.goto(url)
      await page.evaluate(() => {
        window.originalPush = history.pushState
      })
      const { sessionId, initialUrl, attached } = await recorder.services.start({
        cdpEndpoint: 'http://127.0.0.1:' + port,
        url: '',
      })
      assert.equal(attached, true)
      assert.equal(initialUrl, url)
      const other = await context.newPage()
      await other.goto(url)
      await other.getByLabel('Order').fill('unrelated')
      await page.bringToFront()
      await page.getByLabel('Order').fill('42')
      await page.getByRole('button').click()
      await page.getByLabel('Order').fill('43')
      const { recording } = await recorder.services.stop({ sessionId })
      assert.equal(recording.steps[0].operation, 'navigate')
      assert.ok(recording.steps.some((step) => step.operation === 'click'))
      assert.ok(recording.steps.some((step) => step.url === url + 'review' && step.operation === 'navigate'))
      assert.equal(recording.steps.at(-1).value, '43')
      assert.doesNotMatch(JSON.stringify(recording), /unrelated|cdpEndpoint|devtools|bindingName/)
      assert.equal(page.isClosed(), false)
      assert.equal(other.isClosed(), false)
      assert.equal(await page.evaluate(() => history.pushState === window.originalPush), true)
      assert.equal(
        await page.evaluate(() => Object.keys(window).some((key) => key.startsWith('__dshRecord_'))),
        false,
      )
      const generated = await recorder.services.generate({ recording })
      assert.doesNotMatch(generated.script, /browser\.close|page\.close/)
      assert.match(generated.script, /page\.waitForURL/)
      assert.equal(
        generated.commands.find((c) => c.url === url + 'review' && c.operation === 'navigate').options.afterAction,
        true,
      )
      assert.equal(
        generated.commands.some((command) => command.operation === 'close-page'),
        false,
      )
      const replay = await recorder.services.replay({ steps: generated.commands })
      assert.equal(replay.status, 'SUCCESS')
      const next = await recorder.services.start({ cdpEndpoint: 'ws://127.0.0.1:' + port + path, url })
      assert.equal(next.attached, true)
      assert.equal(context.pages().length, 3)
      assert.equal(page.url(), url + 'review')
      const current = context.pages().at(-1)
      await current.evaluate(() =>
        document.body.insertAdjacentHTML(
          'beforeend',
          '<input aria-label="API Key"><input placeholder="请输入密钥"><input autocomplete="one-time-code"><span id="key-label">Private Key</span><input aria-labelledby="key-label">',
        ),
      )
      for (const input of [
        current.getByLabel('API Key'),
        current.getByPlaceholder('请输入密钥'),
        current.locator('[autocomplete]'),
        current.getByLabel('Private Key'),
      ])
        await input.fill('do-not-capture')
      const {
        recording: { steps: sensitive },
      } = await recorder.services.stop({ sessionId: next.sessionId })
      assert.equal(sensitive.filter((s) => s.sensitive && s.value === '[REDACTED]').length, 4)
      assert.doesNotMatch(JSON.stringify(sensitive), /do-not-capture/)
      await recorder.close()
      assert.equal(context.pages().length, 3)
      assert.equal((await recorder.services.status()).sessions, 0)
    } finally {
      await recorder.close()
      await context?.close()
      await rm(profile, { recursive: true, force: true })
      await new Promise((resolve) => server.close(resolve))
    }
  },
)
