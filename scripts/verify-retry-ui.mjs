import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir } from 'node:fs/promises'
import { chromium } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

await verifyUi(async ({ origin }) => {
  const api = `${origin}/api`
  const out = process.env.DSH_WORKBENCH_SHOTS ? process.env.DSH_WORKBENCH_SHOTS + '/' : new URL('../.verification/ui-real/', import.meta.url).pathname
  await mkdir(out, { recursive: true })
  const reservation = createServer()
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve))
  const port = reservation.address().port
  await new Promise((resolve) => reservation.close(resolve))
  const targetUrl = `http://127.0.0.1:${port}/`
  const unique = Date.now()
  const definition = {
    schemaVersion: '1.0', name: `Failed node resume acceptance ${unique}`, description: 'Resume a real failed browser navigation', tags: ['acceptance', 'retry'], category: 'examples', favorite: false,
    settings: { maxConcurrency: 4, maxExecutionMs: 3600000, maxLoopIterations: 1000, maxSubworkflowDepth: 5, timezone: 'Asia/Shanghai' },
    nodes: [
      { id: 'manual', type: 'manual-trigger', name: 'Manual', position: { x: 0, y: 120 }, config: {}, timeoutMs: 30000, retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' }, onError: 'fail', risk: 'low' },
      { id: 'navigate', type: 'browser-navigate', name: 'Navigate temporarily offline', position: { x: 260, y: 120 }, config: { sessionId: `retry-${unique}`, url: targetUrl }, timeoutMs: 5000, retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' }, onError: 'fail', risk: 'high' },
      { id: 'end', type: 'end', name: 'End', position: { x: 540, y: 120 }, config: {}, timeoutMs: 30000, retry: { maxAttempts: 1, delayMs: 0, backoff: 'fixed' }, onError: 'fail', risk: 'low' },
    ],
    edges: [{ id: 'manual-navigate', source: 'manual', target: 'navigate' }, { id: 'navigate-end', source: 'navigate', target: 'end' }],
  }
  const headers = { 'content-type': 'application/json', 'x-studio-csrf': '1' }
  async function waitForRun(id) {
    let run
    for (let attempt = 0; attempt < 100; attempt += 1) {
      run = await (await fetch(`${api}/runs/${id}`)).json()
      if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(run.state)) return run
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    throw new Error(`Run did not finish: ${JSON.stringify(run)}`)
  }
  const created = await fetch(`${api}/workflows`, { method: 'POST', headers, body: JSON.stringify({ definition }) })
  if (created.status !== 201) throw new Error(await created.text())
  const workflow = await created.json()
  const started = await fetch(`${api}/workflows/${workflow.id}/run`, { method: 'POST', headers, body: JSON.stringify({ expectedVersion: workflow.version, confirmRisk: true, input: { preserved: true } }) })
  if (started.status !== 202) throw new Error(await started.text())
  const failedRun = await waitForRun((await started.json()).id)
  assert.equal(failedRun.state, 'FAILED')
  assert.equal(failedRun.nodes.find((node) => node.nodeId === 'navigate').state, 'FAILED')

  const target = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><title>Recovered</title><h1>Recovered</h1>')
  })
  await new Promise((resolve) => target.listen(port, '127.0.0.1', resolve))
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  const errors = []
  const failedResponses = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
  page.on('response', (response) => { if (response.status() >= 400) failedResponses.push(`${response.status()} ${response.url()}`) })
  try {
    await page.goto(`${origin}/executions/${failedRun.id}`)
    await page.locator('.react-flow__node').filter({ hasText: 'Navigate temporarily offline' }).click()
    await page.getByText('异常堆栈', { exact: true }).click()
    await page.getByText('节点配置（模型 Prompt／HTTP 请求）', { exact: true }).click()
    await page.screenshot({ path: `${out}13-failed-node.png` })
    await page.getByRole('button', { name: '从此失败节点续跑' }).click()
    await page.getByRole('button', { name: '确认续跑' }).click()
    await page.waitForURL((url) => /\/executions\/[0-9a-f-]{36}/.test(url.pathname) && !url.pathname.endsWith(failedRun.id))
    const resumedId = page.url().split('/').at(-1)
    const resumedRun = await waitForRun(resumedId)
    assert.equal(resumedRun.state, 'SUCCESS', JSON.stringify(resumedRun))
    assert.equal(resumedRun.workflowVersion, failedRun.workflowVersion)
    assert.deepEqual(resumedRun.input, failedRun.input)
    assert.deepEqual(resumedRun.nodes.find((node) => node.nodeId === 'manual').output, failedRun.nodes.find((node) => node.nodeId === 'manual').output)
    assert.equal(resumedRun.nodes.find((node) => node.nodeId === 'navigate').output.status, 200)
    await page.getByText('成功', { exact: true }).first().waitFor()
    await page.screenshot({ path: `${out}14-resumed-node.png` })
    assert.deepEqual(errors, [])
    assert.deepEqual(failedResponses, [])
    console.log(JSON.stringify({ ok: true, workflowId: workflow.id, failedRunId: failedRun.id, resumedRunId: resumedRun.id, resumedState: resumedRun.state, upstreamOutputReused: true, stackVisible: true, errors: 0, failedResponses: 0 }, null, 2))
  } finally {
    await browser.close()
    await new Promise((resolve) => target.close(resolve))
  }
}, { origin: process.env.DSH_UI_ORIGIN, browser: true })
