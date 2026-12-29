// Requires a built runtime and Playwright Chromium. Only temporary files, loopback sites and a fresh profile are used.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createPlaywrightBrowserServices } from '../dsh/browser.js'
import { startStandalone } from '../packages/server/dist/standalone.js'

const root = await mkdtemp(join(tmpdir(), 'workflow-browser-check-'))
const directory = join(root, 'artifacts')
const secret = 'practice/+ ' + randomUUID()
const order = 'SO-' + randomUUID().slice(0, 8)
const summary = 'id,amount\n' + order + ',117\n'
const checked = []
const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') return res.writeHead(204).end()
  if (req.url === '/manifest.csv') {
    checked.push('download')
    res.writeHead(200, {
      'content-type': 'text/csv',
      'content-disposition': 'attachment; filename="manifest.csv"',
    })
    return res.end(summary)
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  if (req.url === '/report') return res.end('<h1>出库统计</h1><a href="/manifest.csv">下载报表</a>')
  if (req.url !== '/warehouse') return res.end('<h1>未找到</h1>')
  checked.push('warehouse')
  res.end(`<!doctype html><title>仓库出库</title>
    <form id="auth">
      <label>操作员 <input id="user"></label>
      <input placeholder="订单号" id="order">
      <input type="password" id="password" autocomplete="off">
      <button type="submit">登录</button>
    </form>
    <main hidden>
      <select id="warehouse"><option value="gz">广州</option><option value="sh">上海</option></select>
      <label><input type="checkbox" id="urgent">加急</label>
      <input type="file" multiple id="attachments">
      <button id="review">双击复核</button>
      <div id="lines" style="height:64px;overflow:auto">
        <div style="height:300px"><table>
          <tr data-code="A"><td>手套</td></tr><tr data-code="B"><td>口罩</td></tr><tr data-code="C"><td>棉签</td></tr>
        </table></div>
      </div>
      <input id="tracking" aria-label="运单号">
      <button id="save">提交</button><output id="receipt"></output>
    </main>
    <script>
      const el = id => document.getElementById(id)
      let approved = false
      el('auth').onsubmit = event => {
        event.preventDefault()
        if (el('user').value !== '复核员' || el('order').value !== ${JSON.stringify(order)}
          || el('password').value !== ${JSON.stringify(secret)}) return
        // A URL can echo a submitted value under an ordinary query name.
        history.replaceState({}, '', '?display=' + encodeURIComponent(el('password').value))
        el('auth').remove()
        document.querySelector('main').hidden = false
      }
      el('review').ondblclick = () => { approved = true }
      el('save').onclick = async () => {
        const files = await Promise.all([...el('attachments').files].map(f => f.text()))
        if (files.join('/') !== 'stock:9/price:13' || !approved || !el('urgent').checked ||
            el('warehouse').value !== 'sh' || el('tracking').value !== ${JSON.stringify('TRACK-' + order)}) return
        el('receipt').textContent = '已复核 · ' + el('tracking').value
      }
    </script>`)
})
const css = (value) => ({ kind: 'locator', value })
const role = (name) => ({ kind: 'getByRole', value: 'button', options: { name, exact: true } })
const text = (value) => ({ kind: 'getByText', value, options: { exact: true } })
const label = (value) => ({ kind: 'getByLabel', value })
const primary = '{{nodes.open.pageId}}'
const report = '{{nodes.report.pageId}}'
const timestamp = new Date().toISOString()
const confirmation = '已复核 · TRACK-' + order
const data = (id, type, config = {}, bindings) => ({ id, name: id, type, config, bindings })
const backend = createPlaywrightBrowserServices({ dataDirectory: directory, headless: true, allowEvaluate: true })
async function verifyGuardrails() {
  const locked = createPlaywrightBrowserServices({ dataDirectory: directory, headless: true })
  const command = (operation, extra = {}, runId = 'browser-check') =>
    locked.adapter.execute({
      runId,
      nodeId: operation,
      signal: new AbortController().signal,
      input: { operation, ...extra },
    })
  try {
    await command('open')
    await assert.rejects(command('evaluate', { value: '1 + 1' }), { code: 'BROWSER_EVALUATE_DISABLED' })
    await assert.rejects(command('navigate', { url: 'about:blank' }), { code: 'BROWSER_URL_BLOCKED' })
    await assert.rejects(command('screenshot', { value: '../blocked.png' }), { code: 'PATH_TRAVERSAL_BLOCKED' })
    await assert.rejects(command('upload-file', { locator: css('#attachments'), value: '../blocked.txt' }), {
      code: 'PATH_TRAVERSAL_BLOCKED',
    })
    await assert.rejects(command('extract-text', {}, 'other-run'), { code: 'BROWSER_SESSION_NOT_FOUND' })
    await command('close-page')
    await assert.rejects(command('extract-text'), { code: 'BROWSER_PAGE_NOT_FOUND' })
    await locked.adapter.closeRun('browser-check')
    assert.equal((await locked.services.status()).sessions, 0)
  } finally {
    await locked.close()
  }
}
let studio
try {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const site = 'http://127.0.0.1:' + server.address().port
  await mkdir(directory)
  await writeFile(join(directory, 'stock.txt'), 'stock:9')
  await writeFile(join(directory, '单价.txt'), 'price:13')
  studio = await startStandalone({
    port: 0,
    database: ':memory:',
    masterKey: randomUUID(),
    adapters: { browser: backend.adapter },
    browser: backend.services,
    browserDataDirectory: directory,
  })
  const origin = 'http://127.0.0.1:' + studio.app.server.address().port + '/api/'
  async function api(path, payload) {
    const result = await fetch(
      origin + path,
      payload
        ? {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-studio-csrf': '1' },
            body: JSON.stringify(payload),
          }
        : undefined,
    )
    const body = await result.json()
    assert(result.ok, path + ' ' + result.status + ' ' + (body.error?.message ?? ''))
    return body
  }
  const credential = await studio.services.credentials.create({
    name: '临时登录',
    type: 'basic-auth',
    fields: { password: secret },
  })
  const script = await api('browser/scripts', {
    recording: {
      name: '填写运单并提交',
      version: '1.0',
      startedAt: timestamp,
      steps: [
        { id: 'tracking', operation: 'fill', locator: label('运单号'), timestamp, value: 'TRACK-{{input.id}}' },
        { id: 'submit', operation: 'click', locator: role('提交'), timestamp },
        { id: 'wait', operation: 'wait', locator: text(confirmation), timestamp },
        { id: 'receipt', operation: 'extract-text', locator: css('#receipt'), timestamp },
      ],
    },
  })
  const chain = [
    data('start', 'manual-trigger'),
    data('open', 'browser-open'),
    data('navigate', 'browser-navigate', { url: site + '/warehouse' }),
    data('user', 'browser-fill', { locator: label('操作员'), value: '{{run.user}}' }),
    data('order', 'browser-type', { locator: { kind: 'getByPlaceholder', value: '订单号' }, value: '{{run.id}}' }),
    data('credential', 'browser-fill', {
      locator: css('#password'),
      credentialId: credential.id,
      credentialField: 'password',
    }),
    data('login', 'browser-click', { locator: role('登录') }),
    data('ready', 'browser-wait', { locator: css('main') }),
    data('warehouse', 'browser-select', { locator: css('#warehouse'), value: 'sh' }),
    data('urgent', 'browser-check', { locator: label('加急'), value: true }),
    data('ordinary', 'browser-check', { locator: label('加急'), value: false }),
    data('priority', 'browser-check', { locator: label('加急'), value: true }),
    data('uploads', 'browser-upload-file', { locator: css('#attachments'), value: ['stock.txt', '单价.txt'] }),
    data('review', 'browser-double-click', { locator: role('双击复核') }),
    data('items', 'browser-extract-elements', {
      locator: css('tr'),
      options: { attributes: ['data-code'], limit: 2 },
    }),
    data('scroll', 'browser-scroll', { locator: css('#lines'), value: { x: 0, y: 100 } }),
    data('position', 'browser-evaluate', {
      value: '(element, expected) => element.scrollTop === expected',
      locator: css('#lines'),
      options: { argument: 100 },
    }),
    data('quantity', 'browser', {
      operation: 'evaluate',
      value: 'function (k) { return document.querySelectorAll("tr").length * k }',
      options: { argument: 3 },
    }),
    data(
      'delivery',
      'browser-script',
      { scriptId: script.id, scriptVersion: script.version },
      { inputs: [{ name: 'id', type: 'string', required: true, value: '{{run.id}}' }] },
    ),
    data('snapshot', 'browser-screenshot', { options: { fullPage: true } }),
    data('report', 'browser-open', { url: site + '/report' }),
    data('title', 'browser-evaluate', { value: 'document.querySelector("h1").textContent' }),
    data('prior', 'browser', { operation: 'extract-text', locator: css('#receipt'), pageId: primary }),
    data('download', 'browser-download-file', { locator: text('下载报表'), pageId: report }),
    data('close', 'browser-close-page', { pageId: report }),
    data('final', 'browser-extract-text', { locator: css('#receipt') }),
    data('end', 'end'),
  ]
  const definition = {
    name: '双页面出库复核与报表下载',
    nodes: chain.map((n, i) => ({ ...n, position: { x: i * 265, y: 80 }, timeoutMs: 15000 })),
    edges: chain.slice(1).map((node, i) => ({ id: 'e' + i, source: chain[i].id, target: node.id })),
  }
  const catalog = (await api('nodes')).filter((n) => n.category === 'browser')
  assert(catalog.length > 0)
  assert.deepEqual(
    catalog.map((n) => n.type).sort(),
    [...new Set(chain.map((n) => n.type).filter((t) => t.startsWith('browser')))].sort(),
  )
  assert(catalog.every((n) => n.available))
  for (const [key, config, message] of [
    ['download', {}, '定位器'],
    ['items', {}, '定位器'],
    ['prior', { operation: 'download-file' }, '定位器'],
    ['uploads', { locator: css('#attachments'), value: [] }, '文件路径'],
    ['uploads', { locator: css('#attachments'), value: ['stock.txt', 3] }, '文件路径'],
    ['uploads', { locator: css('#attachments'), options: { files: Array(21).fill('stock.txt') } }, '文件路径'],
  ]) {
    const validation = await api('workflows/validate', {
      definition: {
        ...definition,
        nodes: definition.nodes.map((n) => (n.id === key ? { ...n, config } : n)),
      },
    })
    assert(!validation.valid && validation.errors.some((e) => e.nodeId === key && e.message.includes(message)))
  }
  const saved = await api('workflows', { definition })
  const started = await api('workflows/' + saved.id + '/run', {
    input: { id: order, user: '复核员' },
    confirmRisk: true,
  })
  const run = await studio.engine.waitForRun(started.id)
  assert.equal(run.state, 'SUCCESS', run.error)
  const nodes = Object.fromEntries(run.nodes.map((n) => [n.nodeId, n]))
  const result = (id) => nodes[id].output
  assert.equal(run.nodes.length, chain.length)
  assert(run.nodes.every((n) => n.state === 'SUCCESS'))
  assert.deepEqual(checked, ['warehouse', 'download'])
  assert.equal(result('navigate').status, 200)
  assert.equal(result('ready').state, 'visible')
  assert.deepEqual(result('warehouse').selected, ['sh'])
  assert.equal(result('urgent').checked, true)
  assert.equal(result('ordinary').checked, false)
  assert.equal(result('uploads').files.length, 2)
  assert.deepEqual(
    result('items').elements.map((item) => [item.text, item.attributes['data-code']]),
    [
      ['手套', 'A'],
      ['口罩', 'B'],
    ],
  )
  assert.equal(result('position').value, true)
  assert.equal(result('quantity').value, 9)
  assert.deepEqual(result('delivery').extracted, [confirmation])
  assert.notEqual(result('report').pageId, result('open').pageId)
  assert.equal(result('title').value, '出库统计')
  assert.equal(result('prior').pageId, result('open').pageId)
  assert.equal(result('prior').text, confirmation)
  assert.equal(result('download').pageId, result('report').pageId)
  assert.equal(result('download').suggestedFilename, 'manifest.csv')
  assert.equal(await readFile(result('download').path, 'utf8'), summary)
  assert.equal(result('close').closed, true)
  assert.equal(result('final').pageId, result('open').pageId)
  assert.equal(run.output.text, confirmation)
  const screenshot = await fetch(origin + 'runs/' + run.id + '/nodes/' + nodes.snapshot.id + '/screenshot')
  assert.equal(screenshot.status, 200)
  assert.equal(screenshot.headers.get('content-type'), 'image/png')
  assert.equal(Buffer.from(await screenshot.arrayBuffer()).readUInt32BE(0), 0x89504e47)
  const logs = await api('runs/' + run.id + '/logs')
  const serialized = JSON.stringify([run, logs])
  for (const variant of [
    secret,
    encodeURIComponent(secret),
    new URLSearchParams({ v: secret }).toString().slice(2),
  ]) {
    assert(!serialized.includes(variant), 'Credential echo found in browser result or execution log')
  }
  for (let i = 0; i < 50 && (await backend.services.status()).sessions; i++) await sleep(100)
  assert.equal((await backend.services.status()).sessions, 0)
  await verifyGuardrails()
  console.log(
    'Chromium matrix passed:',
    catalog.length,
    'browser types,',
    run.nodes.length,
    'nodes, two pages, upload, download, receipt, credentials, screenshots and session isolation',
  )
} finally {
  await studio?.app.close()
  await backend.close()
  server.closeAllConnections()
  server.close()
  await rm(root, { recursive: true, force: true })
}
