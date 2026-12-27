import { strict as assert } from 'node:assert'
import { readFile, mkdir } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

await verifyUi(
  async ({ origin }) => {
    const out =
      process.env.DSH_SCHEDULE_VERIFICATION_DIR ?? new URL('../.verification/ui-real/', import.meta.url).pathname
    await mkdir(out, { recursive: true })
    const name = '定时内容审核 ' + Date.now()
    const node = (id, type, config = {}) => ({ id, name: id, type, position: { x: 0, y: 0 }, config })
    const definition = {
      name,
      nodes: [
        node('manual', 'manual-trigger'),
        node('event', 'event-trigger', { event: 'approval-request' }),
        node('review', 'human-approval'),
        node('done', 'end'),
      ],
      edges: [
        { id: 'a', source: 'manual', target: 'review' },
        { id: 'b', source: 'event', target: 'review' },
        { id: 'end', source: 'review', sourceHandle: 'approved', target: 'done' },
      ],
    }
    async function request(path, method = 'GET', body) {
      const response = await fetch(origin + '/api' + path, {
        method,
        headers: { 'x-studio-csrf': '1', ...(body == null ? {} : { 'content-type': 'application/json' }) },
        body: JSON.stringify(body),
      })
      if (!response.ok) throw new Error(await response.text())
      if (response.status !== 204) return response.json()
    }
    const browser = await chromium.launch({ headless: true })
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('response', (res) => {
      if (res.status() >= 400) errors.push(res.status() + ' ' + res.url())
    })
    const record = await request('/workflows', 'POST', { definition })
    const schedule = async () => (await request('/schedules')).find((item) => item.workflowId === record.id)
    const button = (name) => page.getByRole('button', { name, exact: true })
    const dialog = page.getByRole('dialog')
    const row = page.locator('article').filter({ hasText: name })
    try {
      await page.goto(origin + '/schedules')
      await button('新建计划').click()
      await dialog.getByRole('combobox', { name: '计划工作流' }).selectOption(record.id)
      await dialog.getByRole('combobox', { name: '触发入口' }).selectOption('event')
      await dialog.getByLabel('Cron（分 时 日 月 周）').fill('0 9 * * 1-5')
      await dialog.getByLabel('运行输入 JSON').fill('{"items":[1,2],"token":"dummy-test-value"}')
      await expect(button('保存计划')).toBeDisabled()
      await dialog.getByRole('checkbox').check()
      await button('保存计划').click()
      await expect(row).toContainText('已启用')
      const created = await schedule()
      assert.equal(created.workflowVersion, 1)
      assert.equal(created.triggerNodeId, 'event')
      assert(created.nextRunAt)
      await row.getByRole('switch').click()
      await button('停用计划').click()
      await expect(row).toContainText('已停用')
      assert.equal((await schedule()).nextRunAt, null)
      await row.getByRole('button', { name: /编辑/ }).click()
      await dialog.getByLabel('IANA 时区').fill('UTC')
      await dialog.getByLabel('运行输入 JSON').fill('{')
      await button('保存计划').click()
      await expect(dialog.getByRole('alert')).toContainText('JSON')
      await dialog.getByLabel('运行输入 JSON').fill('{"items":[2,3],"token":"dummy-test-value"}')
      await button('保存计划').click()
      await expect(row).toContainText('UTC')
      assert.deepEqual((await schedule()).input.items, [2, 3])
      await request('/workflows/' + record.id, 'PATCH', { definition, expectedVersion: 1 })
      await button('刷新计划').click()
      await expect(row).toContainText('已更新至 v2')
      await row.getByRole('switch').click()
      await expect(button('保存计划')).toBeDisabled()
      await dialog.getByRole('checkbox').check()
      await button('保存计划').click()
      await expect(row).toContainText('已启用')
      assert.equal((await schedule()).workflowVersion, 2)
      await page.getByLabel('搜索计划').fill(name)
      const [download] = await Promise.all([page.waitForEvent('download'), button('导出计划').click()])
      const exported = await readFile(await download.path(), 'utf8')
      assert(!exported.includes('dummy-test-value'))
      assert.equal(JSON.parse(exported).length, 1)
      for (const width of [1440, 768, 375]) {
        await page.setViewportSize({ width, height: 900 })
        await page.waitForTimeout(250)
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
        await page.screenshot({ path: out + '/schedule-' + width + '.png' })
      }
      await row.getByRole('button', { name: /删除/ }).click()
      await dialog.getByRole('button', { name: '取消' }).click()
      await expect(row).toHaveCount(1)
      await row.getByRole('button', { name: /删除/ }).click()
      await dialog.getByRole('button', { name: '删除计划' }).click()
      await expect(row).toHaveCount(0)
      assert.equal(await schedule(), undefined)
      assert.deepEqual(errors, [])
      console.log(
        'PASS schedule create, trigger selection, risk, pause, edit, input validation, timezone, version rebinding, masking, delete, 3 viewports',
      )
    } catch (error) {
      console.error((await page.locator('body').innerText()).slice(0, 2800))
      throw error
    } finally {
      await browser.close()
      await request('/workflows/' + record.id, 'DELETE')
    }
  },
  { origin: process.env.DSH_UI_ORIGIN },
)
