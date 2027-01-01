import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import test from 'node:test'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import { generatePlaywrightScript, recordingToBrowserCommands } from '@dsh-workflow/core'
import { guestAction } from '../dsh/guest-action.js'
import { pageControls } from '../app/src/lib/recording-page.ts'
import { createPlaywrightBrowserServices } from '../dsh/browser.js'

const live = { skip: process.env.DSH_TEST_LIVE_BROWSER !== '1', timeout: 45000 }
const site = `<!doctype html><meta charset="utf-8">
<main>
  <span id="print">打印</span><span id="preview">预览</span>
  <button aria-label="打印" aria-labelledby="preview" onclick="this.dataset.clicked='preview'">预览</button>
  <button aria-label="归档" aria-labelledby="print" onclick="this.dataset.clicked='print'">打印</button>
  <label>地区<select><option value="上海">第一仓</option><option value="SH">上海</option></select></label>
  <input id="regenerated" placeholder="编码">
  <button onclick="submitQuery()">查询</button>
  <output></output>
</main>
<script>
function submitQuery() {
  const summary = document.querySelector('input').value+' - '+document.querySelector('select').value
  history.pushState({}, '', '/result')
  const el = document.querySelector('output')
  el.innerText = '查询中'
  setTimeout(()=>el.innerText = '完成 '+summary,600)
}
</script>`

test('recording targets and desktop actions agree on accessible names and select by label', live, async (t) => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(site)
  const controls = await page.evaluate(pageControls, page.url())
  const byName = (name) => controls.find((item) => item.name === name)
  assert.deepEqual(
    controls.slice(0, 2).map((item) => item.name),
    ['预览', '打印'],
  )
  await page.evaluate(guestAction, { operation: 'click', locator: byName('打印').locator })
  assert.equal(await page.locator('[data-clicked]').getAttribute('data-clicked'), 'print')
  await page.evaluate(guestAction, { operation: 'select', locator: byName('地区').locator, value: '上海' })
  assert.equal(await page.locator('select').inputValue(), 'SH')
})

test(
  'independent browser and exported script repair only the original field, preserve SPA state and wait for results',
  live,
  async (t) => {
    const server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html;charset=utf-8' })
      response.end(request.url === '/' ? site : '<main>Reloading the result discards form state</main>')
    })
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
    t.after(() => new Promise((ok) => server.close(ok)))
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const steps = [
      { operation: 'navigate', url },
      {
        operation: 'fill',
        locator: { kind: 'getByLabel', value: '商品编码', options: { exact: true, recordedPlaceholder: '编码' } },
        value: 'AX902',
      },
      {
        operation: 'select',
        locator: { kind: 'getByRole', value: 'combobox', options: { name: '地区', exact: true, byLabel: true } },
        value: '上海',
      },
      {
        operation: 'click',
        locator: { kind: 'getByRole', value: 'button', options: { exact: true, name: '查询' } },
      },
      { operation: 'navigate', url: url + 'result', afterAction: true },
      { operation: 'extract-text', locator: { kind: 'locator', value: 'main' } },
    ].map((step, index) => ({ ...step, id: 'step' + index, timestamp: new Date().toISOString() }))
    const recording = { version: '1.0', name: 'stock', startedAt: steps[0].timestamp, steps }
    const adapter = createPlaywrightBrowserServices({ timeoutMs: 4000 })
    t.after(() => adapter.close())
    const replay = await adapter.services.replay({ steps: recordingToBrowserCommands(recording) })
    assert.match(replay.results.at(-1).text, /完成 AX902 - SH/)
    const script = generatePlaywrightScript(recording).replace('headless: false', 'headless: true')
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', script + '\nconsole.log(extracted_6)\nawait browser.close()'],
      { timeout: 15000 },
    )
    assert.match(stdout, /完成 AX902 - SH/)
  },
)
