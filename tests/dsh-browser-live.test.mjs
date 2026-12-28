import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createPlaywrightBrowserServices } from '../dsh/browser.js'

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
  { skip: process.env.DSH_TEST_LIVE_BROWSER !== '1', timeout: 30_000 },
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
      context = await chromium.launchPersistentContext(profile, {
        headless: true,
        args: ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'],
      })
      const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/)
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
