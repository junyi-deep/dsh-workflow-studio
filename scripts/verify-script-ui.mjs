import { chooseOption } from './choose-option.mjs'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

await verifyUi(
  async ({ origin }) => {
    const out = process.env.DSH_SCRIPT_VERIFICATION_DIR ?? '.verification/ui-real'
    await mkdir(out, { recursive: true })
    const browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('response', (r) => {
      if (r.status() >= 400) errors.push(r.status() + ' ' + r.url())
    })
    const button = (name) => page.getByRole('button', { name, exact: true })
    const steps = page.locator('.react-flow__node[data-id^="step-"]')
    const library = page.locator('#script-library')
    const shot = async (name) => {
      await page.mouse.move(2, 2)
      await page.waitForTimeout(450)
      await page.screenshot({ path: out + '/' + name + '.png' })
    }
    const add = async (name) => {
      await button('添加操作').click()
      await page.getByRole('menuitem', { name, exact: true }).click()
    }
    page.setDefaultTimeout(12000)
    const startedAt = new Date().toISOString()
    const data = {
      recording: {
        version: '1.0',
        name: '订单状态留档',
        startedAt,
        initialUrl: origin + '/api/health',
        steps: [{ id: 'shot', timestamp: startedAt, operation: 'screenshot' }],
      },
    }
    try {
      const saved = await page.request.post(origin + '/api/browser/scripts', {
        data,
        headers: { 'x-studio-csrf': '1' },
      })
      assert.equal(saved.status(), 201)
      const original = await saved.json()
      await page.goto(origin + '/designer/new?draft=script-test')
      await page.getByLabel('工作流名称').fill('订单核验与留档')
      const palette = page.locator('.graph-palette')
      await palette.getByLabel('搜索节点').fill('browser')
      const buttons = palette.locator('.graph-library-item')
      await expect(buttons).toHaveCount(1)
      await expect(buttons).toContainText('浏览器脚本')
      await buttons.click()
      await expect(page.locator('.react-flow__edge')).toHaveCount(2)
      await chooseOption(library, original.id)
      await expect(button('查看编辑脚本')).toBeEnabled()
      await button('查看编辑脚本').click()
      await expect(page.getByLabel('脚本名称')).toHaveValue('订单状态留档')
      await expect(steps).toHaveCount(2)
      await page.getByLabel('脚本名称').fill('核验订单截图')
      await button('保存并返回画布').click()
      await expect(library).toHaveAttribute('data-value', original.id)
      await expect(page.locator('.script-summary')).toContainText('v2')
      await expect(page.getByLabel('工作流名称')).toHaveValue('订单核验与留档')
      await expect(page.locator('.graph-card').filter({ hasText: '核验订单截图' })).toHaveCount(1)
      await shot('script-settings')
      await button('录制新脚本').click()
      await expect(steps).toHaveCount(0)
      await page.getByLabel('脚本名称').fill('复核页面')
      await expect(page.getByLabel('起始 URL')).toHaveValue('')
      await add('等待')
      await page.getByLabel('等待时间（毫秒）').fill('100')
      await add('页面截图')
      await expect(steps).toHaveCount(2)
      await button('保存并返回画布').click()
      await expect(page.locator('.script-summary')).toContainText('v1')
      const created = await library.getAttribute('data-value')
      assert.ok(created && created !== original.id)
      await expect(page.locator('.graph-card').filter({ hasText: '复核页面' })).toHaveCount(1)
      await button('撤销').click()
      await expect(library).toHaveAttribute('data-value', original.id)
      await expect(page.locator('.script-summary')).toContainText('v2')
      await button('手动保存').click()
      await page.waitForURL(/\/designer\/[0-9a-f-]{36}/)
      await button('运行').click()
      await page.getByRole('dialog').getByRole('checkbox').check()
      await button('开始运行').click()
      await page.waitForURL((url) => url.pathname.includes('/designer/') && url.searchParams.has('run'))
      const card = page.locator('.graph-card[data-state="SUCCESS"]').filter({ hasText: '核验订单截图' })
      await card.click({ timeout: 25000 })
      await button('第 2 步 · 页面截图').click()
      await expect(page.locator('.execution-details img')).toBeVisible()
      await expect(page.getByLabel('输出数据')).toContainText(original.id)
      await expect(page.getByLabel('输入数据')).toBeVisible()
      await shot('script-details')
      await button('复制输出').focus()
      await expect(page.getByRole('tooltip')).toContainText('复制输出 JSON')
      // A dirty, pinned script must survive a second recorder route, even if
      // another editor saves a newer revision while the first editor is away.
      const sidebar = (name) => page.getByRole('link', { name, exact: true }).first()
      await sidebar('浏览器录制').click()
      await chooseOption(page.getByLabel('脚本库'), original.id)
      const name = page.getByLabel('脚本名称')
      await expect(name).toHaveValue('核验订单截图')
      await name.fill('临时修订')
      await sidebar('工作流').click()
      await page.waitForURL('**/workflows')
      await sidebar('浏览器录制').click()
      await expect(name).toHaveValue('未命名脚本')
      const latest = await page.request.patch(origin + '/api/browser/scripts/' + original.id, {
        data: { ...data, expectedVersion: 2 },
        headers: { 'x-studio-csrf': '1' },
      })
      assert.equal(latest.status(), 200)
      await page.goBack()
      await page.goBack()
      await expect(name).toHaveValue('临时修订')
      await expect(button('打开最新版本')).toBeVisible()
      await expect(button('保存脚本')).toBeDisabled()
      assert.deepEqual(errors, [])
      console.log('Script UI passed · select, edit v2, new, return, undo, run, preview, keyboard tips')
    } catch (error) {
      await page.screenshot({ path: out + '/script-problem.png' })
      console.error(page.url(), errors)
      throw error
    } finally {
      await browser.close()
    }
  },
  { browser: true },
)
