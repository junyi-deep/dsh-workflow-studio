// Opt-in only. This uses a real, authenticated DSH Web profile and local
// disposable batches. It never targets existing DSH conversations.
import { chromium, expect } from '@playwright/test'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'

const root = resolve('.verification/claude-live')
const storageState = process.env.DSH_TEST_STORAGE_STATE || resolve(root, 'access.json')
const host = 'http://127.0.0.1:31878/workflow-studio'
const portal = 'http://127.0.0.1:31879'
const create = process.argv.includes('--start')
const repeat = process.argv.includes('--repeat')
assert.ok(
  create || process.argv.includes('--inspect'),
  'Pass --start for a new paid model run or --inspect for the latest run.',
)
const browser = await chromium.launch()
const context = await browser.newContext({
  storageState,
  viewport: { width: 1620, height: 1024 },
  locale: 'zh-CN',
})
const api = async (path, body) => {
  const r = await context.request.fetch(host + '/api/' + path, {
    method: body ? 'POST' : 'GET',
    data: body,
    headers: { 'x-studio-csrf': '1' },
    maxRedirects: 0,
  })
  assert.ok(r.ok(), path + ' returned ' + r.status())
  return r.json()
}
const page = await context.newPage()
page.setDefaultTimeout(15000)
const button = (name) => page.getByRole('button', { name, exact: true })
const snapshot = async (name) => {
  await page.mouse.move(1, 1)
  await page.waitForTimeout(750)
  await page.screenshot({ path: resolve(root, name + '.png'), animations: 'disabled' })
}
async function verifyReceipt(output) {
  assert.equal(typeof output, 'string')
  const receiptId = output.match(/OUT-\d+-6042/)?.[0]
  assert(receiptId, 'No new shipment receipt')
  const batches = await (await fetch(portal + '/api/batches')).json()
  const batch = batches.find((b) => b.receipts.some((r) => r.receiptId === receiptId))
  assert.equal(batch.fragile, true)
  assert.equal(batch.dispatched, 1)
  const record = batch.receipts.find((r) => r.receiptId === receiptId)
  assert.equal(record.warehouse, '上海仓')
  assert.equal(record.note, '签收前电话联系')
  assert.equal(record.carrier, '顺丰特快')
  assert.deepEqual(record.balances, { 'LT-240': 22, 'HB-032': 17, 'CB-120': 56 })
  for (const count of Object.values(record.balances)) assert.ok(output.includes(String(count)))
  return receiptId
}
try {
  const route = 'copilot/automation'
  const status = await api(route)
  assert.equal(status.available, true)
  assert.equal(status.source, 'dsh-agent-bridge')
  assert.equal(status.engine, 'claude')
  let job = status.job
  if (create) {
    const url = portal + '/practice?series=' + randomUUID()
    await page.goto(host + '/designer/new?assistant=1')
    await button('Claude Code · 自主执行').click()
    await page
      .getByLabel('自主执行需求')
      .fill(
        '在 ' +
          url +
          ' 筛选上海仓已付款的加急订单，选择顺丰特快，备注“签收前电话联系”，完成全部复核并提交出库，返回回执编号和各商品剩余库存。',
      )
    await button('同意并开始自主执行').click()
    await expect
      .poll(
        async () => {
          job = (await api(route)).job
          return job?.url === url && job.status !== 'running'
        },
        { timeout: 930000, intervals: [2200] },
      )
      .toBe(true)
  }
  assert.equal(job.status, 'success', job.error)
  assert(job.calls > 0)
  assert.equal(new URL(job.url).origin, portal)
  assert.equal(new URL(job.url).pathname, '/practice')
  const dir = resolve(root, 'reports', job.id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const archive = (name, value) =>
    writeFileSync(resolve(dir, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  archive('task.json', job)
  const flow = await api('workflows/' + job.workflowId)
  const pack = await api('library/export', { workflowIds: [job.workflowId] })
  assert.equal(pack.workflows.length, 1)
  assert.equal(pack.scripts.length, job.scripts.length)
  assert.equal(flow.version, job.runs.at(-1).version)
  const nodes = flow.definition.nodes
  assert.equal(nodes.length, job.scripts.length + 3)
  assert.deepEqual(
    nodes.map((n) => n.type),
    ['manual-trigger', ...job.scripts.map(() => 'browser-script'), 'template', 'end'],
  )
  const steps = pack.scripts.flatMap((s) => s.recording.steps)
  assert.deepEqual(
    steps.filter((s) => s.operation === 'navigate').map((s) => s.url),
    [job.url],
  )
  assert(
    steps.every((s) =>
      ['navigate', 'click', 'check', 'select', 'fill', 'wait', 'extract-text', 'screenshot'].includes(s.operation),
    ),
  )
  assert(steps.some((s) => s.locator?.value === '#check-fragile'))
  assert(
    nodes
      .slice(1, -2)
      .every(
        (n, i) =>
          n.config.pageGroup === 'studio-auto-' + job.id &&
          n.config.scriptId === job.scripts[i].id &&
          n.config.scriptVersion === job.scripts[i].version,
      ),
  )
  archive('shipment.workflows.json', pack)
  const runs = await Promise.all(job.runs.map((r) => api('runs/' + r.id)))
  const first = runs[0],
    last = runs.at(-1)
  assert.equal(first.state, 'FAILED')
  assert(first.nodes.some((n) => n.error?.includes('check-fragile')))
  assert(job.events.some((e) => e.kind === 'repair' && e.text.includes('易碎')))
  assert.equal(last.state, 'SUCCESS')
  assert.equal(last.nodes.length, nodes.length)
  assert(last.nodes.every((n) => n.state === 'SUCCESS'))
  const receipt = await verifyReceipt(last.output)
  assert.equal(job.output, last.output)
  const firstObservation = job.events.find((e) => e.kind === 'step' && e.text.includes('OUT-'))
  assert(firstObservation && !firstObservation.text.includes(receipt))
  const report = {
    job: job.id,
    workflow: flow.id,
    version: flow.version,
    modelCalls: job.calls,
    scripts: pack.scripts.length,
    steps: steps.length,
    nodes: nodes.length,
    failed: first.id,
    success: last.id,
    receipt,
  }
  if (repeat) {
    const { id } = await api('workflows/' + flow.id + '/run', { expectedVersion: flow.version, confirmRisk: true })
    let run
    await expect
      .poll(
        async () => {
          run = await api('runs/' + id)
          return run.state
        },
        { timeout: 95000 },
      )
      .toBe('SUCCESS')
    report.replayed = await verifyReceipt(run.output)
    assert.notEqual(report.replayed, receipt)
    assert.equal((await api(route)).job.calls, job.calls)
    report.replayId = id
  }
  await page.goto(host + '/designer/' + job.workflowId + '?assistant=1')
  await button('Claude Code · 自主执行').click()
  await expect(page.locator('.react-flow__node')).toHaveCount(nodes.length)
  await button('适应画布').click()
  await snapshot('verified-graph')
  await page.goto(host + '/executions/' + last.id)
  await button('适应画布').click()
  await snapshot('verified-run')
  archive('verification-' + Date.now() + '.json', report)
  console.log(JSON.stringify(report, null, 2))
} finally {
  await browser.close()
}
