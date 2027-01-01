import { chooseOption } from './choose-option.mjs'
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
      await chooseOption(dialog.getByRole('combobox', { name: '计划工作流' }), record.id)
      await chooseOption(dialog.getByRole('combobox', { name: '触发入口' }), 'event')
      const choose = (name, value) => chooseOption(dialog.getByRole('combobox', { name, exact: true }), value)
      const code = dialog.locator('.schedule-summary code')
      const cron = dialog.getByLabel('Cron（分 时 日 月 周）')
      await expect(dialog.locator('select, datalist')).toHaveCount(0)
      await expect(button('时间选择')).toHaveAttribute('aria-pressed', 'true')
      await expect(code).toHaveText('0 9 * * 1-5')
      await button('周六').click()
      await expect(code).toHaveText('0 9 * * 1,2,3,4,5,6')
      await button('周六').click()
      await choose('执行分钟', '35')
      await choose('执行小时', '16')
      await expect(code).toHaveText('35 16 * * 1-5')
      await expect(dialog.locator('time')).toHaveCount(3)
      await expect(dialog.locator('time').first()).toContainText('16:35')
      await page.mouse.move(0, 0)
      // A closing popover restores focus asynchronously. Wait for that
      // handoff before checking the next keyboard target, even on a busy host.
      const hour = dialog.getByRole('combobox', { name: '执行小时' })
      await expect(hour).toBeFocused()
      await page.screenshot({ path: out + '/schedule-visual.png' })
      const period = dialog.getByRole('combobox', { name: '循环周期' })
      await period.hover()
      await expect(page.getByRole('tooltip')).toContainText('选择循环周期')
      await page.mouse.move(0, 0)
      await expect(page.getByRole('tooltip')).toHaveCount(0)
      await page.keyboard.press('Shift+Tab')
      await expect(period).toBeFocused()
      await expect(page.getByRole('tooltip')).toContainText('选择循环周期')
      // The dialog's scroll container can finish its focus scroll after paint.
      await dialog.dispatchEvent('scroll')
      await expect(page.getByRole('tooltip')).toContainText('选择循环周期')
      await period.press('ArrowDown')
      await page.getByRole('listbox', { name: '循环周期' }).waitFor()
      await page.keyboard.press('Home')
      await page.keyboard.press('Enter')
      await choose('执行间隔', '15')
      await expect(code).toHaveText('*/15 * * * *')
      await choose('循环周期', 'hour')
      await choose('执行间隔', '4')
      await expect(code).toHaveText('35 */4 * * *')
      await choose('循环周期', 'day')
      await expect(code).toHaveText('35 16 * * *')
      await choose('循环周期', 'month')
      await choose('执行日期', '31')
      await expect(code).toHaveText('35 16 31 * *')
      await choose('循环周期', 'year')
      await choose('执行月份', '2')
      await expect(code).toHaveText('35 16 29 2 *')
      await expect(dialog.locator('time')).toHaveCount(3)
      await button('Cron 表达式').click()
      await expect(cron).toHaveValue('35 16 29 2 *')
      await cron.fill('5,35 10 * * 1-5')
      await button('时间选择').click()
      await expect(code).toHaveText('5,35 10 * * 1-5')
      await expect(dialog).toContainText('无法直接转换')
      await button('Cron 表达式').click()
      await expect(cron).toHaveValue('5,35 10 * * 1-5')
      await cron.fill('0 9 * * 1-5')
      await button('时间选择').click()
      await expect(period).toHaveText('每周')
      const zone = dialog.getByRole('combobox', { name: 'IANA 时区' })
      await zone.click()
      const search = page.getByRole('searchbox', { name: '搜索IANA 时区' })
      await search.fill('asia/tokyo')
      await expect(page.getByRole('option')).toHaveCount(1)
      await search.press('Enter')
      await expect(zone).toHaveText('Asia/Tokyo')
      await choose('IANA 时区', 'Asia/Shanghai')
      await zone.click()
      await search.press('Escape')
      await expect(zone).toBeFocused()
      await page.setViewportSize({ width: 375, height: 812 })
      await page.waitForTimeout(300)
      await page.screenshot({ path: out + '/schedule-visual-mobile.png' })
      assert.ok(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth))
      await page.setViewportSize({ width: 1440, height: 900 })
      await dialog.getByLabel('运行输入 JSON').fill('{"items":[1,2],"token":"dummy-test-value"}')
      await expect(button('保存计划')).toBeDisabled()
      await dialog.getByRole('checkbox').check()
      await button('保存计划').click()
      await expect(row).toContainText('已启用')
      const created = await schedule()
      assert.equal(created.workflowVersion, 1)
      assert.equal(created.triggerNodeId, 'event')
      assert.equal(created.cron, '0 9 * * 1-5')
      assert(created.nextRunAt)
      await row.getByRole('switch').click()
      await button('停用计划').click()
      await expect(row).toContainText('已停用')
      assert.equal((await schedule()).nextRunAt, null)
      await row.getByRole('button', { name: /编辑/ }).click()
      await chooseOption(dialog.getByRole('combobox', { name: 'IANA 时区' }), 'UTC')
      await dialog.getByLabel('运行输入 JSON').fill('{')
      await button('保存计划').click()
      await expect(dialog.getByRole('alert')).toContainText('JSON')
      await dialog.getByLabel('运行输入 JSON').fill('{"items":[2,3],"token":"dummy-test-value"}')
      await button('保存计划').click()
      await expect(row).toContainText('UTC')
      assert.deepEqual((await schedule()).input.items, [2, 3])
      await request('/workflows/' + record.id, 'PATCH', { definition, expectedVersion: 1 })
      await button('刷新计划').click()
      await expect(row).toContainText('工作流已更新')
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
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(origin + '/designer/new?draft=schedule')
      await page.locator('.react-flow__node[data-id="start"]').click()
      await chooseOption(page.getByRole('combobox', { name: '触发方式' }), 'schedule-trigger')
      await expect(page.locator('.schedule-summary code')).toHaveText('0 9 * * 1-5')
      await chooseOption(page.getByRole('combobox', { name: '循环周期' }), 'month')
      await chooseOption(page.getByRole('combobox', { name: '执行日期' }), '27')
      await expect(page.locator('.schedule-summary code')).toHaveText('0 9 27 * *')
      await expect(page.locator('.schedule-upcoming time')).toHaveCount(3)
      await page.mouse.move(0, 0)
      await page.waitForTimeout(300)
      await page.screenshot({ path: out + '/schedule-trigger.png' })
      await button('Cron 表达式').click()
      await expect(page.getByLabel('Cron（分 时 日 月 周）')).toHaveValue('0 9 27 * *')
      await page.getByLabel('Cron（分 时 日 月 周）').fill('30 13 1 1 *')
      await button('时间选择').click()
      await expect(page.getByRole('combobox', { name: '循环周期' })).toHaveText('每年')
      assert.deepEqual(errors, [])
      console.log(
        'PASS schedule time picker, timezone search, Cron round-trip, 3 upcoming runs, create, trigger selection, risk, pause, edit, input validation, timezone, version rebinding, masking, delete, 3 viewports',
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
