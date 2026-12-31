import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { chromium } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

await verifyUi(async ({ origin }) => {
  const api = `${origin}/api`
  const out = process.env.DSH_WORKBENCH_SHOTS ? process.env.DSH_WORKBENCH_SHOTS + '/' : new URL('../.verification/ui-real/', import.meta.url).pathname
  await mkdir(out, { recursive: true })
  const unique = Date.now()
  const sessionId = `ui-screenshot-${unique}`
  const definition = {
    schemaVersion: '1.0', name: `Browser screenshot acceptance ${unique}`, description: 'Real Chromium screenshot preview acceptance', tags: ['acceptance', 'browser'], category: 'examples', favorite: false,
    settings: { maxConcurrency: 4, maxExecutionMs: 3600000, maxLoopIterations: 1000, maxSubworkflowDepth: 5, timezone: 'Asia/Shanghai' },
    nodes: [
      { id: 'manual', type: 'manual-trigger', name: 'Manual', position: { x: 0, y: 120 }, config: {}, timeoutMs: 30000, retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' }, onError: 'fail', risk: 'low' },
      { id: 'navigate', type: 'browser-navigate', name: 'Open Studio', position: { x: 250, y: 120 }, config: { sessionId, url: origin }, timeoutMs: 30000, retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' }, onError: 'fail', risk: 'high' },
      { id: 'shot', type: 'browser-screenshot', name: 'Capture screenshot', position: { x: 500, y: 120 }, config: { sessionId, value: { path: `screenshots/acceptance-${unique}.png`, fullPage: true } }, timeoutMs: 30000, retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' }, onError: 'fail', risk: 'high' },
      { id: 'end', type: 'end', name: 'End', position: { x: 750, y: 120 }, config: {}, timeoutMs: 30000, retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' }, onError: 'fail', risk: 'low' },
    ],
    edges: [
      { id: 'manual-navigate', source: 'manual', target: 'navigate' },
      { id: 'navigate-shot', source: 'navigate', target: 'shot' },
      { id: 'shot-end', source: 'shot', target: 'end' },
    ],
  }
  const headers = { 'content-type': 'application/json', 'x-studio-csrf': '1' }
  const created = await fetch(`${api}/workflows`, { method: 'POST', headers, body: JSON.stringify({ definition }) })
  if (created.status !== 201) throw new Error(await created.text())
  const workflow = await created.json()
  const started = await fetch(`${api}/workflows/${workflow.id}/run`, { method: 'POST', headers, body: JSON.stringify({ expectedVersion: workflow.version, confirmRisk: true, input: {} }) })
  if (started.status !== 202) throw new Error(await started.text())
  let run = await started.json()
  for (let attempt = 0; attempt < 100 && !['SUCCESS', 'FAILED', 'CANCELLED'].includes(run.state); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 150))
    run = await (await fetch(`${api}/runs/${run.id}`)).json()
  }
  assert.equal(run.state, 'SUCCESS', JSON.stringify(run))
  const shotRun = run.nodes.find((node) => node.nodeId === 'shot')
  assert.ok(shotRun?.output?.path)

  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  const errors = []
  const failed = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
  page.on('response', (response) => { if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`) })
  try {
    await page.goto(`${origin}/executions/${run.id}`)
    await page.locator('.react-flow__node').filter({ hasText: 'Capture screenshot' }).click()
    const image = page.getByRole('img', { name: 'shot 浏览器截图' })
    await image.waitFor({ timeout: 10000 })
    await page.waitForFunction(() => {
      const element = document.querySelector('img[alt="shot 浏览器截图"]')
      return element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0
    })
    assert.ok((await image.getAttribute('src')).startsWith('blob:'))
    assert.ok(await image.evaluate((element) => element.naturalWidth > 0))
    await page.screenshot({ path: `${out}12-browser-screenshot.png` })

    await page.goto(`${origin}/designer/${workflow.id}`)
    await page.locator('.react-flow__node').first().waitFor()
    await page.waitForTimeout(500)
    await page.locator('.graph-save-state[data-saved="true"]').waitFor({state:'attached'})
    assert.equal(await page.getByText(/将自动保存|本地草稿/).count(), 0)

    await page.goto(`${origin}/designer/new`)
    await page.getByRole('button', { name: /File Read data/ }).click()
    await page.getByRole('button', { name: /Map logic/ }).click()
    await page.getByRole('button', { name: '自动布局' }).click()
    await page.waitForTimeout(250)
    const source = page.locator('.react-flow__node').filter({ hasText: 'file-read' })
    const target = page.locator('.react-flow__node').filter({ hasText: 'map' })
    const edgeIds = () => page.locator('.react-flow__edge').evaluateAll(edges => edges.map(e => e.dataset.id).sort())
    const before = await edgeIds()
    assert.equal(before.length, 2, 'File Read is inserted between the protected start and end nodes')
    const from = await source.locator('.react-flow__handle-right').first().boundingBox()
    const to = await target.locator('.react-flow__handle-left').first().boundingBox()
    assert.ok(from && to)
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 })
    await page.mouse.up()
    await page.getByText(/端口类型不兼容：File Read 输出 string，Map 需要 array/).waitFor()
    assert.deepEqual(await edgeIds(), before, 'Incompatible port drag must preserve the existing edges')

    assert.deepEqual(errors, [])
    assert.deepEqual(failed, [])
    console.log(JSON.stringify({ ok: true, workflowId: workflow.id, runId: run.id, runState: run.state, screenshotDecoded: true, designerDirty: false, incompatibleConnectionRejected: true, errors: 0, failedResponses: 0, screenshot: `${out}12-browser-screenshot.png` }, null, 2))
  } finally {
    await browser.close()
  }
}, { origin: process.env.DSH_UI_ORIGIN, browser: true })
