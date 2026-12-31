import { chooseOption } from './choose-option.mjs'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { chromium } from '@playwright/test'

import { verifyUi } from './ui-verification-server.mjs'
await verifyUi(
  async ({ origin }) => {
    const out = new URL('../.verification/ui-real/', import.meta.url).pathname
    await mkdir(out, { recursive: true })
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        if ((await fetch(`${origin}/api/health`)).ok) break
      } catch {
        /* server is starting */
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }

    const browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, acceptDownloads: true })
    const page = await context.newPage()
    page.setDefaultTimeout(8500)
    const errors = []
    const failed = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text())
    })
    page.on('response', (response) => {
      if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`)
    })
    const shot = (name) => page.screenshot({ path: `${out}${name}.png` })
    const workflowName = `UI 验收 ${Date.now()}`

    try {
      await page.goto(`${origin}/`)
      await page.getByRole('heading',{ name:'工作区概览',exact:true }).waitFor()
      await shot('01-dashboard')

      await page.goto(`${origin}/designer/new`)
      await page.locator('.react-flow__edge').waitFor()
      assert.equal(await page.locator('.react-flow__node').count(), 2)
      await page.getByRole('button', { name: /Template data/ }).click()
      await page.locator('.react-flow__node').filter({hasText: 'template'}).waitFor()
      await page.getByRole('button', { name: '自动布局' }).click()
      await page.waitForTimeout(300)
      assert.equal(await page.locator('.react-flow__edge').count(), 2)
      await page.getByLabel('工作流名称').fill(workflowName)
      const createdResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && /\/api\/workflows$/.test(new URL(response.url()).pathname),
      )
      await page.getByRole('button', { name: '手动保存' }).click()
      assert.equal((await createdResponse).status(), 201)
      await page.waitForURL(/\/designer\/[0-9a-f-]{36}/)
      const workflowId = page.url().split('/').at(-1)
      await shot('02-designer')

      await page.getByRole('button', { name: '带参数运行', exact: true }).click()
      await page.getByLabel('输入 JSON', {exact:true}).waitFor()
      await page.getByRole('button', {name:'取消', exact:true}).click()
      await page.getByRole('button', { name: '运行', exact: true }).click()
      await page.waitForURL((url) => url.pathname.includes('/designer/') && url.searchParams.has('run'))
      await page.getByText('成功', { exact: true }).first().waitFor({ timeout: 10_000 })
      await page.getByRole('tab', { name: '日志' }).click()
      await page.getByText('Run SUCCESS', { exact: true }).waitFor()
      await shot('03-inspector')
      const runId = new URL(page.url()).searchParams.get('run')
      const run = await (await fetch(`${origin}/api/runs/${runId}`)).json()
      assert.equal(run.state, 'SUCCESS')
      assert.equal(run.nodes.filter((node) => node.state === 'SUCCESS').length, 3)

      await page.goto(`${origin}/workflows`)
      await page.getByText(workflowName, { exact: true }).waitFor()
      await shot('04-library')

      await page.goto(`${origin}/schedules`)
      await page.getByRole('button', { name: '新建计划', exact: true }).click()
      await chooseOption(page.getByRole('combobox', { name: '计划工作流' }), workflowId)
      await page.getByRole('button',{name:'Cron 表达式',exact:true}).click()
      await page.getByLabel('Cron（分 时 日 月 周）').fill('0 9 * * 1-5')
      await page.getByRole('button', { name: '保存计划' }).click()
      await page.getByText('0 9 * * 1-5', { exact: true }).last().waitFor()
      await shot('05-schedules')

      await page.goto(`${origin}/credentials`)
      await page.getByRole('button', { name: '添加凭据', exact: true }).click()
      await page.getByLabel('名称', { exact: true }).fill('UI 验收密钥')
      await page.getByLabel('apiKey').fill('test-secret-not-for-production')
      await page.getByRole('button', { name: '安全保存' }).click()
      await page.getByText('UI 验收密钥', { exact: true }).last().waitFor()
      assert.equal(await page.getByText('test-secret-not-for-production').count(), 0)
      await shot('06-credentials')

      await page.goto(`${origin}/settings`)
      await chooseOption(page.getByRole('combobox', { name: '界面主题' }), 'dark')
      await page.locator('html[data-theme=dark]').waitFor()
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark')
      await shot('07-settings-dark')

      await page.setViewportSize({ width: 375, height: 812 })
      await page.goto(`${origin}/`)
      await page.getByRole('heading',{ name:'工作区概览',exact:true }).waitFor()
      const widths = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        inner: window.innerWidth,
      }))
      assert.ok(widths.scroll <= widths.inner, `mobile horizontal overflow: ${JSON.stringify(widths)}`)
      await shot('08-mobile-dashboard')
      await page.getByRole('button', { name: '打开导航' }).click()
      await page.getByRole('navigation', { name: '主导航' }).waitFor()
      await shot('09-mobile-navigation')

      assert.deepEqual(errors, [], `browser errors: ${errors.join('\n')}`)
      assert.deepEqual(failed, [], `failed responses: ${failed.join('\n')}`)
      console.log(
        JSON.stringify(
          {
            ok: true,
            workflowId,
            runId,
            runState: run.state,
            mobileWidths: widths,
            errors: errors.length,
            failedResponses: failed.length,
            screenshots: out,
          },
          null,
          2,
        ),
      )
    } catch (error) {
      await shot('99-failure').catch(() => {})
      console.error('Browser errors:', errors)
      console.error('Failed responses:', failed)
      console.error('Page text:', (await page.locator('body').innerText()).slice(0, 6000))
      throw error
    } finally {
      await browser.close()
    }
  },
  { origin: process.env.DSH_UI_ORIGIN },
)
