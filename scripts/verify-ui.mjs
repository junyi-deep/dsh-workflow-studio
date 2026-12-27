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

    async function connect(sourceText, targetText) {
      const source = page.locator('.react-flow__node').filter({ hasText: sourceText })
      const target = page.locator('.react-flow__node').filter({ hasText: targetText })
      const from = await source.locator('.react-flow__handle-right').first().boundingBox()
      const to = await target.locator('.react-flow__handle-left').first().boundingBox()
      assert.ok(from && to, `Cannot connect ${sourceText} to ${targetText}`)
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
      await page.mouse.down()
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 16 })
      await page.mouse.up()
      await page.waitForTimeout(150)
      console.log(
        `Connected ${sourceText} -> ${targetText}; edges=${await page.locator('.react-flow__edge').count()}`,
      )
    }

    try {
      await page.goto(`${origin}/`)
      await page.getByRole('heading',{ name:'工作区概览',exact:true }).waitFor()
      await shot('01-dashboard')

      await page.goto(`${origin}/designer/new`)
      await page.getByRole('button', { name: /Manual Trigger trigger/ }).click()
      await page.getByRole('button', { name: /Template data/ }).click()
      await page.getByRole('button', { name: /End control/ }).click()
      await page.getByRole('button', { name: '自动布局' }).click()
      await page.waitForTimeout(300)
      await connect('manual-trigger', 'template')
      await connect('template', 'end')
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

      await page.getByRole('button', { name: '运行', exact: true }).click()
      await page.getByRole('button', { name: '开始运行', exact: true }).click()
      await page.waitForURL(/\/executions\/[0-9a-f-]{36}/)
      await page.getByText('成功', { exact: true }).first().waitFor({ timeout: 10_000 })
      await page.getByRole('tab', { name: '日志' }).click()
      await page.getByText('Run SUCCESS', { exact: true }).waitFor()
      await shot('03-inspector')
      const runId = page.url().split('/').at(-1)
      const run = await (await fetch(`${origin}/api/runs/${runId}`)).json()
      assert.equal(run.state, 'SUCCESS')
      assert.equal(run.nodes.filter((node) => node.state === 'SUCCESS').length, 3)

      await page.goto(`${origin}/workflows`)
      await page.getByText(workflowName, { exact: true }).waitFor()
      await shot('04-library')

      await page.goto(`${origin}/schedules`)
      await page.getByRole('button', { name: '新建计划', exact: true }).click()
      await page.getByRole('combobox', { name: '计划工作流' }).selectOption(workflowId)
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
      await page.getByRole('combobox', { name: '界面主题' }).selectOption('dark')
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
