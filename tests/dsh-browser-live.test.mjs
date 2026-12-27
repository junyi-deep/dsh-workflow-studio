import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
        steps: [...generated.commands, { operation: 'extract-text', locator: { kind: 'locator', value: '#result' } }],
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
