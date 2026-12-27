import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile } from 'node:fs/promises'
import { chromium } from '@playwright/test'
import { WebSocket } from 'ws'
import { apply } from '../dsh/index.js'

const routes = []
const upgrades = new Map()
const listeners = new Map()
let effect
const server = createServer((req, res) => {
  const pathname = new URL(req.url, 'http://local').pathname
  const route = routes.filter(([path]) => pathname === path || pathname.startsWith(`${path}/`)).sort((a, b) => b[0].length - a[0].length)[0]
  if (route) route[1](req, res)
  else { res.writeHead(404); res.end() }
})
server.on('upgrade', (req, socket, head) => {
  const handler = upgrades.get(new URL(req.url, 'http://local').pathname)
  if (handler) handler(req, socket, head)
  else socket.destroy()
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const ctx = {
  webServer: {
    getOrigin: () => origin,
    register(route) { routes.push([route.path, route.handler]); return () => {} },
    registerUpgrade(route) { upgrades.set(route.path, route.handler); return () => {} },
  },
  effect(callback) { effect = callback() },
  on(name, callback) { listeners.set(name, callback); return () => listeners.delete(name) },
  logger: { info() {} },
}
let dispose
let socket
let browser
try {
  apply(ctx, { database: ':memory:', browserDataDirectory: new URL('../.verification/hosted-browser/', import.meta.url).pathname })
  dispose = await effect
  const health = await fetch(`${origin}/workflow-studio/api/health`)
  assert.equal(health.status, 200)
  socket = new WebSocket(`${origin.replace('http:', 'ws:')}/workflow-studio/api/events`)
  const ready = new Promise((resolve, reject) => {
    socket.once('message', (data) => resolve(JSON.parse(String(data))))
    socket.once('error', reject)
  })
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  assert.equal((await ready).type, 'ready')

  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  const errors = []
  const failed = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
  page.on('response', (response) => { if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`) })
  await page.goto(`${origin}/workflow-studio/`)
  await page.getByRole('heading',{ name:'工作区概览',exact:true }).waitFor()
  assert.equal(await page.evaluate(() => window.__DSH_WORKFLOW_BASE__), '/workflow-studio/api')
  await page.goto(`${origin}/workflow-studio/designer/new`)
  await page.getByLabel('工作流名称').waitFor()
  assert.equal(new URL(page.url()).pathname, '/workflow-studio/designer/new')
  await mkdir(new URL('../.verification/', import.meta.url), { recursive: true })
  await page.screenshot({ path: new URL('../.verification/hosted-studio.png', import.meta.url).pathname })
  assert.deepEqual(errors, [])
  assert.deepEqual(failed, [])

  const definition = JSON.parse(await readFile(new URL('../examples/04-parallel-join.json', import.meta.url), 'utf8'))
  const created = await fetch(`${origin}/workflow-studio/api/workflows`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-studio-csrf': '1' }, body: JSON.stringify({ definition }) })
  assert.equal(created.status, 201)
  const workflow = await created.json()
  const started = await fetch(`${origin}/workflow-studio/api/workflows/${workflow.id}/run`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-studio-csrf': '1' }, body: JSON.stringify({ expectedVersion: workflow.version, confirmRisk: true }) })
  assert.equal(started.status, 202)
  const run = await started.json()
  let finalRun
  for (let index = 0; index < 100; index += 1) {
    finalRun = await (await fetch(`${origin}/workflow-studio/api/runs/${run.id}`)).json()
    if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(finalRun.state)) break
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.equal(finalRun.state, 'SUCCESS')
  console.log(JSON.stringify({ ok: true, contract: 'mock Cordis webServer + real internal Runtime', staticAssets: true, deepRoute: true, api: true, webSocket: true, runState: finalRun.state, errors: 0, failedResponses: 0 }, null, 2))
} finally {
  socket?.terminate()
  await browser?.close()
  if (dispose) await dispose()
  await new Promise((resolve) => server.close(resolve))
}
