import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { createDshModelAdapter, createDshCopilotServices } from '../dsh/adapters.js'
import { verifyUi } from './ui-verification-server.mjs'

const out = '.verification/recording-assistant'
await mkdir(out, { recursive: true })
let clicks = 0,
  visits = 0
const fixture = createServer((req, res) => {
  if (req.url === '/action') {
    clicks++
    res.end('OK')
    return
  }
  if (req.url === '/') visits++
  res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' })
  res.end(
    '<h1 id="title">库存查询</h1><input id="search" placeholder="查询编号" value="PRIVATE_TEST_INPUT"><input type="password" value="PRIVATE_PASSWORD"><button id="query" onclick="fetch(\'/action\').then(()=>document.getElementById(\'result\').textContent=\'库存 80\')">查询库存</button><div id="result">准备</div>',
  )
})
await new Promise((ok) => fixture.listen(0, '127.0.0.1', ok))
const url = 'http://127.0.0.1:' + fixture.address().port + '/'
const calls = []
const ctx = {
  llm: {
    listProviders: () => [{ id: 'fixture' }],
    listModels: async () => [{ id: 'test' }],
    async *stream({ messages, system }) {
      const input = JSON.parse(messages[0].content[0].text)
      calls.push(input)
      assert.match(system, /design browser recordings/)
      const locator = (value) => ({ kind: 'locator', value })
      const steps = [
        { operation: 'navigate', url },
        { operation: 'fill', locator: locator(input.feedback ? '#search' : '#retired'), value: 'A-101' },
        { operation: 'click', locator: locator('#query') },
        { operation: 'extract-text', locator: locator('#result') },
      ]
      const response = input.prompt.includes('危险操作')
        ? { steps: [{ operation: 'evaluate', value: 'ignored' }], summary: 'blocked' }
        : { name: '库存查询', summary: '找到查询编号和查询按钮。将填写编号，查询库存并提取结果。', steps }
      yield { type: 'text-delta', text: JSON.stringify(response) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  },
}
const dsh = {
  available: true,
  listModels: () => [],
  listAgents: () => [],
  listSkills: () => [],
  copilot: createDshCopilotServices(ctx, createDshModelAdapter(ctx)),
}
try {
  await verifyUi(
    async ({ origin }) => {
      const browser = await chromium.launch()
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
      page.setDefaultTimeout(12500)
      const errors = []
      page.on('pageerror', (e) => errors.push(e.message))
      const button = (name) => page.getByRole('button', { name, exact: true })
      const prompt = page.getByLabel('描述浏览器操作')
      const shot = async (name) => {
        await page.mouse.move(0, 0)
        await page.waitForTimeout(350)
        await page.screenshot({ path: out + '/' + name + '.png' })
      }
      try {
        await page.goto(origin + '/recorder')
        await button('AI 录制助手').click()
        await expect(button('自动探索')).toBeDisabled()
        await page.getByLabel('起始 URL').fill(url)
        await prompt.fill('查询 A-101 的库存并提取结果')
        await button('自动探索').click()
        await button('应用到录制').waitFor()
        assert.equal(calls.length, 2)
        assert.ok(calls[0].page.controls.some((c) => c.label === '查询编号'))
        assert.deepEqual(calls[1].feedback.missing, [2])
        assert.ok(!JSON.stringify(calls).includes('PRIVATE_'))
        assert.equal(clicks, 0)
        assert.equal(visits, 1)
        await expect(page.locator('.rec-stage .react-flow__node')).toHaveCount(6)
        await expect(button('保存脚本')).toBeDisabled()
        await expect(page.getByText(/已重试一次/)).toBeVisible()
        await shot('preview')
        await button('应用到录制').click()
        await button('撤销 AI 录制').click()
        await expect(page.locator('.rec-stage .react-flow__node')).toHaveCount(2)
        await prompt.fill('危险操作')
        await button('生成步骤').click()
        await page.getByText(/助手生成的步骤不可用/).waitFor()
        await expect(button('应用到录制')).toHaveCount(0)
        await button('关闭录制助手').click()
        await button('开始录制').click()
        await button('停止录制').waitFor()
        await page.waitForTimeout(620)
        const seen = visits
        await button('AI 录制助手').click()
        await prompt.fill('查询 A-101 的库存并提取结果')
        await button('自动探索').click()
        await button('应用到录制').waitFor()
        await expect(button('应用到录制')).toBeDisabled()
        assert.equal(visits, seen)
        await button('停止录制').click()
        await button('应用到录制').click()
        await expect(page.getByLabel('脚本名称', { exact: true })).toHaveValue('库存查询')
        await button('在独立浏览器回放').click()
        assert.equal(clicks, 0)
        await button('确认回放').click()
        await page.getByText(/回放 SUCCESS/).waitFor()
        await expect.poll(() => clicks).toBe(1)
        await page.setViewportSize({ width: 390, height: 844 })
        await expect(button('生成步骤')).toBeInViewport()
        await shot('narrow')
        await button('关闭录制助手').click()
        await button('保存脚本').click()
        await page.waitForURL(/scriptId=/)
        assert.deepEqual(errors, [])
        console.log(
          'Recording assistant: fresh and live page, no form data, locator correction, restricted operations, preview, undo, replay and save passed.',
        )
      } catch (err) {
        await shot('failure')
        console.error((await page.locator('body').innerText()).slice(-630), errors, calls.length)
        throw err
      } finally {
        await browser.close()
      }
    },
    { browser: true, dsh },
  )
} finally {
  fixture.close()
}
