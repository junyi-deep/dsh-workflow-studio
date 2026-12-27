import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { chromium, expect } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

await verifyUi(
  async ({ origin }) => {
    const apiOrigin = (process.env.DSH_UI_ORIGIN && process.env.DSH_API_ORIGIN) || origin
    const out =
      process.env.DSH_RECORDER_VERIFICATION_DIR ?? new URL('../.verification/ui-real/', import.meta.url).pathname
    await mkdir(out, { recursive: true })
    const name = 'Recorder UI ' + Date.now()
    const node = (id, type, x, y, config = {}) => ({ id, type, name: id, position: { x, y }, config })
    const definition = {
      name,
      nodes: [
        node('manual', 'manual-trigger', 0, 100),
        node('condition', 'if', 280, 100, { condition: 'true' }),
        node('yes', 'end', 560, 0),
        node('no', 'end', 560, 240),
      ],
      edges: [
        { id: 'in', source: 'manual', target: 'condition' },
        { id: 'true', source: 'condition', sourceHandle: 'true', condition: 'input != null', target: 'yes' },
        { id: 'false', source: 'condition', sourceHandle: 'false', target: 'no' },
      ],
    }
    async function request(path, init = {}) {
      const res = await fetch(apiOrigin + '/api' + path, {
        headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), 'x-studio-csrf': '1' },
        ...init,
      })
      if (!res.ok) throw new Error('API failed ' + res.status + ' ' + (await res.text()))
      return res.status === 204 ? null : res.json()
    }
    const workflow = await request('/workflows', { method: 'POST', body: JSON.stringify({ definition }) })
    const served = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      // The second transition arrives after the first polling cycle, while the
      // user is editing the first step. No external webpage is involved.
      res.end(
        '<!doctype html><title>Local recorder fixture</title><main>Local recorder page</main><script>setTimeout(()=>history.pushState({}, "", "/next"), 1700)</script>',
      )
    })
    await new Promise((resolve) => served.listen(0, '127.0.0.1', resolve))
    const initial = 'http://127.0.0.1:' + served.address().port + '/'
    const browser = await chromium.launch({ headless: true })
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
    const errors = []
    const failed = []
    const sessions = async () => (await request('/dsh/browser/status')).sessions
    const baseline = await sessions()
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text())
    })
    page.on('response', (response) => {
      if (response.status() >= 400) failed.push(response.status() + ' ' + response.url())
    })
    const button = (name) => page.getByRole('button', { name, exact: true })
    const articles = page.locator('article')
    try {
      await page.goto(origin + '/recorder')
      await button('开始录制').waitFor()
      await page.getByLabel('起始 URL').fill(initial)
      await button('开始录制').click()
      await expect(page.getByText('正在录制', { exact: true })).toBeVisible({ timeout: 30000 })
      await articles.first().waitFor({ timeout: 30000 })
      await articles
        .first()
        .getByLabel('页面地址')
        .fill(initial + 'edited')
      await expect(articles).toHaveCount(2, { timeout: 8000 })
      await expect(articles.first().getByLabel('页面地址')).toHaveValue(initial + 'edited')
      await button('下移步骤 1').click()
      await button('上移步骤 2').click()
      await button('停止并关闭').click()
      await page.getByText('录制已生成，可继续编辑', { exact: true }).waitFor({ timeout: 30000 })
      await expect.poll(sessions).toBe(baseline)
      const script = page.getByLabel('生成的 Playwright 脚本')
      await expect(script).toHaveValue(/edited/)
      await button('重录步骤 2').click()
      await page.getByRole('dialog').getByRole('radio').first().check({ timeout: 30000 })
      await button('替换此步骤').click()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect.poll(sessions).toBe(baseline)
      await expect(articles).toHaveCount(2)
      await expect(articles.first().getByLabel('页面地址')).toHaveValue(initial + 'edited')
      await button('删除步骤 2').click()
      await expect(articles).toHaveCount(1)
      await expect(script).toHaveValue(/edited/)
      for (const format of ['script', 'nodes']) {
        if (format === 'nodes') await button('节点 JSON').click()
        const [download] = await Promise.all([page.waitForEvent('download'), button('下载生成结果').click()])
        const text = await readFile(await download.path(), 'utf8')
        if (format === 'nodes') assert.equal(JSON.parse(text)[0].url, initial + 'edited')
        else assert.equal(text.match(/page\.goto/g)?.length, 1)
      }
      await button('Playwright 脚本').click()
      await button('在独立浏览器回放').click()
      await button('确认回放').click()
      await page.getByText(/回放 SUCCESS/).waitFor({ timeout: 30000 })
      await expect.poll(sessions).toBe(baseline)
      await page.screenshot({ path: out + '/10-recorder.png' })
      for (const width of [375, 768, 1440]) {
        await page.setViewportSize({ width, height: 960 })
        await page.waitForTimeout(300)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
      }
      await button('插入现有工作流').click()
      await page.getByRole('combobox', { name: '录制目标工作流' }).selectOption(workflow.id)
      await page.getByRole('combobox', { name: '插入位置' }).selectOption('edge:true')
      await expect(page.getByLabel('版本变更预览')).toContainText('保留条件 input != null')
      await button('确认保存新版本').click()
      await page.waitForURL('**/designer/' + workflow.id, { timeout: 10000 })
      const saved = await request('/workflows/' + workflow.id)
      assert.equal(saved.version, 2)
      const inserted = saved.definition.nodes.filter((item) => item.type === 'browser-navigate')
      assert.equal(inserted.length, 1)
      assert.equal(inserted[0].config.url, initial + 'edited')
      assert.deepEqual(
        saved.definition.edges.find((edge) => edge.id === 'true'),
        { ...definition.edges[1], target: inserted[0].id },
      )
      assert.deepEqual(
        saved.definition.edges.find((edge) => edge.id === 'false'),
        definition.edges[2],
      )
      assert(saved.definition.edges.some((edge) => edge.source === inserted[0].id && edge.target === 'yes'))
      const prior = await request('/workflows/' + workflow.id + '/versions/1')
      assert.equal(prior.definition.nodes.length, 4)
      await page.locator('.react-flow__node').filter({ hasText: 'Browser navigate 1' }).waitFor({ timeout: 15000 })
      await page.screenshot({ path: out + '/11-recorder-designer.png' })
      // Unmounting the recorder must close its active Chromium session.
      await page.goto(origin + '/recorder')
      await page.getByLabel('起始 URL').fill(initial)
      await button('开始录制').click()
      await articles.first().waitFor({ timeout: 30000 })
      await page.getByRole('link', { name: '工作流', exact: true }).first().click()
      await expect.poll(sessions, { timeout: 10000 }).toBe(baseline)
      assert.deepEqual(errors, [])
      assert.deepEqual(failed, [])
      console.log(
        JSON.stringify(
          {
            ok: true,
            workflowId: workflow.id,
            recordedSteps: 2,
            insertedBrowserNodes: 1,
            retainedEdits: true,
            retake: true,
            downloads: true,
            branchPreserved: true,
            replay: true,
            sessionsReleased: true,
          },
          null,
          2,
        ),
      )
    } catch (error) {
      await page.screenshot({ path: out + '/99-recorder-failure.png' }).catch(() => {})
      console.error('Browser errors:', errors)
      console.error('Failed responses:', failed)
      console.error('Page text:', (await page.locator('body').innerText()).slice(0, 3500))
      throw error
    } finally {
      await browser.close()
      await new Promise((resolve) => served.close(resolve))
      await request('/workflows/' + workflow.id, { method: 'DELETE' })
    }
  },
  { origin: process.env.DSH_UI_ORIGIN, browser: true },
)
