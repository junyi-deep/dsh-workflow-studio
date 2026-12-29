// Run from a fresh checkout after npm run build:runtime and npx playwright install chromium.
// This uses only disposable browser profiles, local mock order data and an in-memory Studio.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'
import { launchCdpFixture } from '../tests/fixtures/cdp-browser.mjs'
import { verifyUi } from './ui-verification-server.mjs'

const out = fileURLToPath(new URL('../.verification/release017/', import.meta.url))
const save = (file, value) => writeFile(join(out, file), JSON.stringify(value, null, 2) + '\n')
const phases = [
  ['lookup', '查询仓库库存', '杭州', '拣货'],
  ['packing', '核对包装规格', '防震箱', '面单'],
  ['dispatch', '发运并保价', '次日达', '运单'],
  ['receipt', '归档签收回执', '电子签收', '已归档'],
]

async function recordScripts(request, fixtureUrl) {
  const profile = await mkdtemp(join(tmpdir(), 'studio-dispatch-'))
  let context
  try {
    // Chromium chooses a free port. Never discover or attach to the user's profile.
    const fixture = await launchCdpFixture(profile)
    context = fixture.context
    const { port, path } = fixture
    const page = context.pages()[0]
    page.setDefaultTimeout(5000)
    await page.goto(fixtureUrl)
    const scripts = []
    let code = 'SO-1234'
    for (const [index, [id, name, choice, prefix]] of phases.entries()) {
      const cdpEndpoint = index % 2 ? 'ws://127.0.0.1:' + port + path : 'http://127.0.0.1:' + port
      const { sessionId, attached } = await request('/browser/recorder/start', { cdpEndpoint })
      assert.equal(attached, true)
      const pane = page.locator('fieldset').nth(index)
      await pane.getByRole('textbox').fill(code)
      // Native keyboard input produces trusted select events like a real user.
      await pane.getByRole('listbox').press('ArrowDown')
      await expect(pane.getByRole('listbox')).toHaveValue(choice)
      await pane.getByRole('checkbox').check()
      await pane.getByRole('button').click()
      await expect(pane.locator('output')).toHaveText(prefix + '-1234')
      const { recording } = await request('/browser/recorder/stop', { sessionId })
      assert.equal(page.isClosed(), false)
      assert.equal(recording.steps[0].operation, 'navigate')
      assert.equal(recording.initialUrl, fixtureUrl)
      for (const operation of ['fill', 'check', 'click', 'select'])
        assert.ok(
          recording.steps.some((step) => step.operation === operation),
          name + ' missing ' + operation,
        )
      assert.equal(recording.steps.filter((step) => step.operation === 'click').length, 1)
      // Simulate the two edits in the recorder: continue on the previous page and
      // bind each next form to the actual result from the previous script.
      if (index > 0) {
        delete recording.initialUrl
        recording.steps.shift()
      }
      recording.name = name
      const field = recording.steps.find((step) => step.operation === 'fill')
      assert.equal(field.value, code)
      field.value = index ? '{{ input.extracted[0] }}' : '{{ input.orderId }}'
      const append = (operation, selector) =>
        recording.steps.push({
          id: id + '-' + operation,
          timestamp: new Date().toISOString(),
          operation,
          ...(operation === 'screenshot' ? { value: { fullPage: true } } : {}),
          ...(selector ? { locator: { kind: 'locator', value: selector } } : {}),
        })
      append('wait', '#result' + index)
      append('extract-text', '#result' + index)
      if (index === phases.length - 1) {
        append('extract-elements', 'ol li')
        append('screenshot')
      }
      const script = await request('/browser/scripts', { recording })
      assert.equal(script.commands.length, recording.steps.length)
      assert.ok(script.commands.every((step) => step.operation !== 'close-page' && step.options.recorderStepId))
      assert.equal(script.commands.filter((step) => step.operation === 'navigate').length, index ? 0 : 1)
      scripts.push(script)
      code = prefix + '-1234'
    }
    return scripts
  } finally {
    await context?.close()
    await rm(profile, { recursive: true, force: true })
  }
}

function dispatchWorkflow(scripts) {
  const nodes = []
  const edges = []
  function node(id, type, name, x, y, config = {}) {
    nodes.push({ id, type, name, position: { x: x * 265, y: y * 140 }, config })
  }
  function link(source, target, sourceHandle, targetHandle) {
    edges.push({ id: source + '-' + target, source, target, sourceHandle, targetHandle })
  }
  function chain(...ids) {
    for (let i = 1; i < ids.length; i++) link(ids[i - 1], ids[i])
  }

  node('start', 'manual-trigger', '开始 · 导入批次', 0, 0)
  node('read', 'csv', '解析订单清单', 1, 0, { operation: 'parse' })
  node('eligible', 'filter', '筛选保价订单', 2, 0, { condition: 'NUMBER(item.amount) >= 500' })
  node('hasOrder', 'if', '有待处理订单', 3, 0, { condition: 'input.length > 0' })
  node('empty', 'end', '无合格订单', 4, 0)
  node('first', 'template', '提取首笔订单', 4, 1, { template: '{{ input[0] }}' })
  node('parallel', 'parallel', '并行核验', 5, 1)
  node('order', 'json', '订单序列化', 6, 0, { operation: 'stringify' })
  node('parsed', 'json', '校验订单结构', 7, 0, { operation: 'parse' })
  node('policy', 'knowledge-search', '匹配配送规则', 6, 1, {
    query: '{{ input.city }}',
    documents: ['杭州 次日达', '苏州 隔日达'],
  })
  node('rule', 'template', '读取本地规则', 7, 1, { template: '{{ input.results[0].text }}' })
  node('route', 'data-transform', '生成配送优先级', 6, 2, {
    operations: [{ type: 'set', field: 'priority', value: '加急' }],
  })
  node('hold', 'delay', '等待调度窗口', 7, 2, { ms: 35 })
  node('verified', 'join', '汇合核验结果', 8, 1, { mode: 'all' })
  chain('start', 'read', 'eligible', 'hasOrder')
  link('hasOrder', 'empty', 'false')
  link('hasOrder', 'first', 'true')
  link('first', 'parallel')
  chain('parallel', 'order', 'parsed', 'verified')
  chain('parallel', 'policy', 'rule', 'verified')
  chain('parallel', 'route', 'hold', 'verified')

  node('ticket', 'template', '生成审批摘要', 0, 4, {
    template: {
      orderId: '{{ input.parsed.orderId }}',
      priority: '{{ input.hold.priority }}',
      rule: '{{ input.rule }}',
    },
  })
  node('approve', 'human-approval', '审核高额订单', 1, 4, { message: '确认保价发运？' })
  node('rejected', 'end', '审批退回', 2, 3)
  node('release', 'template', '放行订单', 2, 4, { template: '{{ input.input }}' })
  for (const [i, script] of scripts.entries()) {
    node(phases[i][0], 'browser-script', script.name, 3 + i, 4, {
      scriptId: script.id,
      scriptVersion: script.version,
      pageGroup: 'shipping',
    })
  }
  node('archived', 'if', '校验回执', 7, 4, { condition: 'MATCHES(input.extracted[0], "^已归档-[0-9]{4}$")' })
  node('review', 'end', '待人工核实', 8, 4)
  chain('verified', 'ticket', 'approve')
  link('approve', 'rejected', 'rejected')
  link('approve', 'release', 'approved')
  chain('release', ...phases.map((phase) => phase[0]), 'archived')
  link('archived', 'review', 'false')

  node('lines', 'template', '读取签收明细', 0, 6.5, { template: '{{ input.extracted[1] }}' })
  node('products', 'map', '提取商品描述', 1, 6.5, { expression: 'item.text' })
  node('loop', 'loop', '逐项复核', 2, 6.5)
  node('audit', 'template', '记录核对结果', 3, 5.95, { template: { line: '{{ input.item }}', verified: true } })
  node('results', 'template', '汇总复核清单', 3, 7.25, { template: '{{ input.results }}' })
  node('export', 'csv', '导出签收明细', 4, 7.25, { operation: 'stringify' })
  node('report', 'template', '生成发运报告', 5, 7.25, { template: { details: '{{ input }}', status: '已签收' } })
  node('end', 'end', '完成 · 签收归档', 6, 7.25)
  link('archived', 'lines', 'true')
  chain('lines', 'products', 'loop')
  link('loop', 'audit', 'loop')
  link('audit', 'loop', undefined, 'next')
  link('loop', 'results', 'done')
  chain('results', 'export', 'report', 'end')
  return {
    name: '仓配联动 · 高额订单保价与签收核验',
    description: '本地回归测试，含 CDP 录制、规则检索、人工审批、跨脚本会话和签收明细复核。',
    exampleInput: 'orderId,amount,city\nSO-3712,35,苏州\nSO-7821,860,杭州',
    tags: ['回归', '仓配'],
    category: 'examples',
    nodes,
    edges,
  }
}

const outcome = (run, id) => run.nodes.find((node) => node.nodeId === id)
async function executeTests(request, fixture) {
  const scripts = await recordScripts(request, fixture.url)
  assert.equal((await request('/dsh/browser/status')).sessions, 0)
  const definition = dispatchWorkflow(scripts)
  const workflow = await request('/workflows', { definition })
  await save('pipeline-workflow.json', { definition, scripts })
  console.log(
    'Recorded',
    scripts.map((script) => [script.name, script.commands.length]),
    'nodes',
    definition.nodes.length,
  )
  const first = scripts[0]
  const update = await request(
    '/browser/scripts/' + first.id,
    {
      expectedVersion: first.version,
      recording: { ...first.recording, name: first.name + ' · 修订' },
    },
    'PATCH',
  )
  assert.equal(update.version, first.version + 1)

  async function poll(id, state) {
    const deadline = Date.now() + 35000
    let run
    do {
      run = await request('/runs/' + id)
      if (run.state === state) return run
      if (['SUCCESS', 'CANCELLED', 'FAILED'].includes(run.state)) break
      await sleep(75)
    } while (Date.now() < deadline)
    const last = run.nodes.filter((node) => ['WAITING', 'FAILED', 'RUNNING'].includes(node.state))
    throw Error(
      'Expected ' +
        state +
        ' but got ' +
        run.state +
        ' ' +
        JSON.stringify(last.length ? last : run.nodes.slice(-2)).slice(-2000),
    )
  }
  const start = async (input = definition.exampleInput) =>
    (
      await request('/workflows/' + workflow.id + '/run', {
        expectedVersion: workflow.version,
        confirmRisk: true,
        input,
      })
    ).id
  const approve = (id, approved) =>
    request('/runs/' + id + '/approve', {
      nodeId: 'approve',
      approved,
      comment: approved ? '同意发运' : '需要复核',
    })
  const empty = await poll(await start('orderId,amount,city\nSO-1324,22,苏州'), 'SUCCESS')
  assert.equal(outcome(empty, 'empty').state, 'SUCCESS')
  const rejected = await poll(await start(), 'WAITING')
  await approve(rejected.id, false)
  const declined = await poll(rejected.id, 'SUCCESS')
  assert.equal(outcome(declined, 'rejected').state, 'SUCCESS')
  assert.ok(!declined.nodes.some((node) => node.nodeId === 'lookup' && node.state === 'SUCCESS'))
  const pending = await poll(await start(), 'WAITING')
  assert.deepEqual(outcome(pending, 'ticket').output, {
    orderId: 'SO-7821',
    priority: '加急',
    rule: '杭州 次日达',
  })
  assert.equal(outcome(pending, 'approve').state, 'WAITING')
  // A transport failure on the first page tests exact step attribution and
  // allows resume from the first script, without an earlier browser session.
  fixture.offline = true
  await approve(pending.id, true)
  const failed = await poll(pending.id, 'FAILED')
  const error = outcome(failed, 'lookup').error
  assert.match(JSON.stringify(error), /第 1 步 · navigate 失败/)
  fixture.offline = false
  const retry = await request('/runs/' + failed.id + '/retry-from', { nodeId: 'lookup' })
  const success = await poll(retry.id, 'SUCCESS')
  assert.equal(outcome(success, 'end').state, 'SUCCESS')
  assert.equal(outcome(success, 'lookup').output.name, first.name)
  // Run a different order end to end, including approval. This must not reuse
  // either the original recording's order number or the retry's browser page.
  const fresh = await poll(await start('orderId,amount,city\nSO-4920,999,杭州'), 'WAITING')
  await approve(fresh.id, true)
  const direct = await poll(fresh.id, 'SUCCESS')
  assert.equal(outcome(direct, 'end').state, 'SUCCESS')
  assert.equal(outcome(direct, 'receipt').output.extracted[0], '已归档-4920')
  assert.notEqual(outcome(direct, 'receipt').output.last.pageId, outcome(success, 'receipt').output.last.pageId)
  const pages = new Set()
  for (const [index, [id, , , prefix]] of phases.entries()) {
    const { output, state } = outcome(success, id)
    assert.equal(state, 'SUCCESS')
    assert.equal(output.extracted[0], prefix + '-7821')
    assert.equal(output.steps.length, scripts[index].commands.length)
    for (const step of output.steps) {
      assert.ok(step.output.sessionId && step.output.pageId)
      pages.add(step.output.sessionId + '/' + step.output.pageId)
    }
  }
  assert.equal(pages.size, 1)
  assert.ok(outcome(success, 'receipt').output.last.path.endsWith('.png'))
  assert.deepEqual(outcome(success, 'products').output, ['工位灯 × 2', '线夹 × 6', '支架 × 1'])
  assert.equal(success.nodes.filter((node) => node.nodeId === 'audit' && node.state === 'SUCCESS').length, 3)
  const report = outcome(success, 'end').output
  assert.match(report.details, /支架 × 1,true/)
  await expect.poll(async () => (await request('/dsh/browser/status')).sessions).toBe(0)
  console.log('Execution assertions passed', report)
  const summary = (run) => ({
    id: run.id,
    state: run.state,
    nodes: run.nodes.map(({ nodeId, state, iteration, error, durationMs }) => ({
      nodeId,
      state,
      iteration,
      error,
      durationMs,
    })),
  })
  await save('pipeline-result.json', {
    testedAt: new Date().toISOString(),
    nodeCount: definition.nodes.length,
    edgeCount: definition.edges.length,
    nodeTypes: [...new Set(definition.nodes.map((node) => node.type))],
    scripts: phases.map(([nodeId]) => outcome(success, nodeId).output),
    pageCount: pages.size,
    runs: [empty, declined, failed, success, direct].map(summary),
    report,
  })
  return { workflow, scripts, failed, success, definition }
}

async function screenshots(origin, { workflow, scripts, failed, success, definition }) {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1140 }, deviceScaleFactor: 1.5 })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.setDefaultTimeout(7500)
    async function take(url, filename, count, selected) {
      await page.goto(origin + url)
      const nodes = page.locator('.react-flow__node')
      await expect(nodes).toHaveCount(count)
      if (url.startsWith('/designer/')) await page.getByRole('button', { name: '收起节点库' }).click()
      const fit = page.getByRole('button', { name: '适应画布', exact: true })
      if (await fit.isVisible()) await fit.click()
      await page.waitForTimeout(550)
      if (selected) {
        await nodes.and(page.locator('[data-id="' + selected + '"]')).click()
        await page.waitForTimeout(450)
      }
      await page.mouse.move(2, 2)
      await page.screenshot({ path: join(out, filename + '.png'), animations: 'disabled' })
    }
    await take('/designer/' + workflow.id, 'pipeline-design', definition.nodes.length)
    await take('/executions/' + failed.id, 'pipeline-failure', definition.nodes.length, 'lookup')
    await page.locator('.react-flow__node[data-id="start"]').click()
    await expect(page.locator('.execution-details')).not.toContainText('第 1 步 · navigate 失败')
    await page.getByRole('button', { name: '查看全部节点' }).click()
    await page.getByRole('button', { name: '定位失败节点' }).click()
    await expect(page.locator('.execution-details')).toContainText('第 1 步 · navigate 失败')
    const failedNode = page.locator('.react-flow__node[data-id="lookup"]')
    await expect
      .poll(async () => {
        const card = await failedNode.boundingBox()
        const canvas = await page.locator('.graph-stage').boundingBox()
        const x = card.x + card.width / 2 - canvas.x - canvas.width / 2
        const y = card.y + card.height / 2 - canvas.y - canvas.height / 2
        return Math.hypot(x, y)
      })
      .toBeLessThan(3)
    await page.mouse.move(2, 2)
    await page.screenshot({ path: join(out, 'pipeline-focus.png'), animations: 'disabled' })
    await take('/executions/' + success.id, 'pipeline-success', definition.nodes.length, 'receipt')
    const last = scripts.at(-1)
    const image = page.getByRole('img', { name: 'receipt 浏览器截图' })
    const [response] = await Promise.all([
      page.waitForResponse((response) => response.url().includes('/screenshot?step=' + last.commands.length)),
      page.getByRole('button', { name: /第 [0-9]+ 步 · 页面截图/ }).click(),
    ])
    assert.equal(response.status(), 200)
    assert.equal(response.headers()['content-type'], 'image/png')
    await writeFile(join(out, 'pipeline-receipt.png'), await response.body())
    await expect.poll(() => image.evaluate((element) => element.naturalWidth)).toBeGreaterThan(0)
    await image.scrollIntoViewIfNeeded()
    await page.mouse.move(2, 2)
    await page.screenshot({ path: join(out, 'pipeline-step.png'), animations: 'disabled' })
    await take(
      '/recorder?scriptId=' + last.id + '&version=' + last.version,
      'pipeline-recorder',
      last.commands.length + 2,
    )
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}

await mkdir(out, { recursive: true })
await verifyUi(
  async ({ origin, target }) => {
    async function request(path, body, method = body ? 'POST' : 'GET') {
      const res = await fetch(target + '/api' + path, {
        method,
        headers: { 'x-studio-csrf': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      })
      if (!res.ok) throw Error(method + ' ' + path + ' ' + res.status + ' ' + (await res.text()))
      return res.json()
    }
    const page = await readFile(new URL('./fixtures/dispatch.html', import.meta.url))
    const fixture = { offline: false }
    const server = createServer((req, res) => {
      if (fixture.offline) return req.socket.destroy()
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(page)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    fixture.url = 'http://127.0.0.1:' + server.address().port + '/'
    try {
      const results = await executeTests(request, fixture)
      await screenshots(origin, results)
      console.log('Browser pipeline passed. Results:', out)
      if (process.argv.includes('--preview')) {
        console.log('已启动临时工作区，按 Ctrl+C 退出并清理。')
        console.log('工作流设计', origin + '/designer/' + results.workflow.id)
        console.log('执行明细', origin + '/executions/' + results.success.id)
        console.log('故障定位', origin + '/executions/' + results.failed.id)
        for (const script of results.scripts)
          console.log(script.name, origin + '/recorder?scriptId=' + script.id + '&version=' + script.version)
        await new Promise((resolve) => {
          const stop = () => {
            process.off('SIGINT', stop)
            process.off('SIGTERM', stop)
            resolve()
          }
          process.once('SIGINT', stop)
          process.once('SIGTERM', stop)
        })
      }
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  },
  { browser: true },
)
