import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { unzipSync, strFromU8 } from 'fflate'
import { verifyUi } from './ui-verification-server.mjs'

const authToken = randomUUID()
const out = '.verification/skill-ui'
await mkdir(out, { recursive: true })
await verifyUi(
  async ({ origin }) => {
    const browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
    page.setDefaultTimeout(12000)
    const errors = []
    const requests = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('request', (request) => {
      if (request.url() === origin + '/api/skills/export') requests.push(request)
    })
    await page.addInitScript((token) => sessionStorage.setItem('studio:auth:/api', token), authToken)
    const button = (name) => page.getByRole('button', { name, exact: true })
    const open = button('导出 Skill')
    const dialog = page.getByRole('dialog', { name: '导出 Skill' })
    const archive = button('下载 Skill ZIP')
    const shot = async (name) => {
      await page.mouse.move(0, 0)
      await page.waitForTimeout(350)
      await page.screenshot({ path: out + '/' + name + '.png' })
    }
    const request = async (path, data, method = 'POST') => {
      const result = await page.request.fetch(origin + '/api/' + path, {
        method,
        data,
        headers: { authorization: 'Bearer ' + authToken, 'x-studio-csrf': '1' },
      })
      assert.equal(result.status(), method === 'POST' ? 201 : 200)
      return result.json()
    }
    const checkDialog = async (name) => {
      await expect(dialog).toContainText(name)
      for (const text of ['SKILL.md', 'scripts/', 'references/', '脱敏']) await expect(dialog).toContainText(text)
      await archive.focus()
      await expect(page.getByRole('tooltip')).toContainText('压缩包')
      await dialog.getByRole('button', { name: '取消' }).focus()
      assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
    }
    const download = async (type, name) => {
      const [file] = await Promise.all([page.waitForEvent('download'), archive.click()])
      await expect(dialog).toHaveCount(0)
      const request = requests.at(-1)
      assert.equal(request.headers().authorization, 'Bearer ' + authToken)
      assert.equal(request.headers()['x-studio-csrf'], '1')
      const filename = file.suggestedFilename()
      assert.ok(filename.startsWith('dsh-' + type + '-') && filename.endsWith('.zip'))
      const base = filename.slice(0, -4) + '/'
      const files = unzipSync(await readFile(await file.path()))
      const ref = type === 'workflow' ? 'references/workflow.json' : 'references/recording-1.json'
      for (const path of [
        'SKILL.md',
        'scripts/import.mjs',
        'references/guide.md',
        'references/manifest.json',
        ref,
      ])
        assert.ok(files[base + path]?.length, path)
      assert.equal(JSON.parse(strFromU8(files[base + ref])).name, name)
      if (type === 'recording') assert.ok(files[base + 'scripts/recording-1.mjs']?.length)
      assert.equal(
        Object.values(files).some((v) => strFromU8(v).includes(authToken)),
        false,
      )
      return request.postDataJSON()
    }
    try {
      const definition = JSON.parse(
        await readFile(new URL('../examples/02-filter-map.json', import.meta.url), 'utf8'),
      )
      definition.name = '每日订单核对'
      definition.exampleInput[0].password = authToken
      const workflow = await request('workflows', { definition })
      await page.goto(origin + '/workflows')
      await button('更多操作').click()
      const skillItem = page.getByRole('menuitem', { name: '导出 Skill', exact: true })
      await skillItem.hover()
      await expect(page.getByRole('tooltip')).toContainText('导出工作流')
      await skillItem.click()
      await checkDialog('每日订单核对')
      await shot('library')
      assert.deepEqual(await download('workflow', definition.name), {
        workflowId: workflow.id,
        expectedVersion: workflow.version,
      })
      await expect(button('更多操作')).toBeFocused()
      await button('更多操作').click()
      await skillItem.click()
      await expect(dialog).toContainText('已保存工作流')
      await request(
        'workflows/' + workflow.id,
        { definition: { ...definition, name: '订单核对更新版' }, expectedVersion: workflow.version },
        'PATCH',
      )
      await archive.click()
      await expect(dialog.getByRole('alert')).toContainText('工作流已经更新')
      await page.keyboard.press('Escape')
      await expect(button('更多操作')).toBeFocused()
      await page.goto(origin + '/designer/new')
      await page.getByLabel('工作流名称').fill('本地草稿')
      await button('更多工作流操作').click()
      await open.hover()
      await expect(page.getByRole('tooltip')).toContainText('导出 Skill')
      await open.click()
      await checkDialog('本地草稿')
      await button('取消').click()
      await expect(dialog).toHaveCount(0)
      await expect(open).toBeFocused()
      assert.equal(requests.length, 2)
      await page.setViewportSize({ width: 375, height: 780 })
      await expect(open).toBeInViewport()
      await expect(button('运行')).toBeInViewport()
      await shot('designer-mobile')
      await open.click()
      await checkDialog('本地草稿')
      await shot('dialog-mobile')
      let pending
      await page.route(
        '**/api/skills/export',
        (route) => {
          pending = route
        },
        { times: 1 },
      )
      await archive.click()
      await expect.poll(() => Boolean(pending)).toBe(true)
      await expect(archive).toHaveAttribute('aria-busy', 'true')
      await button('停止导出').click()
      await expect(open).toBeFocused()
      await pending.abort()
      await open.click()
      await page.route(
        '**/api/skills/export',
        (route) => route.fulfill({ status: 503, json: { error: { message: '服务暂时不可用，请重试。' } } }),
        { times: 1 },
      )
      await archive.click()
      await expect(dialog.getByRole('alert')).toContainText('请重试')
      const draft = await download('workflow', '本地草稿')
      assert.equal(draft.definition.name, '本地草稿')
      await expect(page.getByLabel('工作流名称')).toHaveValue('本地草稿')

      const startedAt = new Date().toISOString()
      const script = await request('browser/scripts', {
        recording: {
          version: '1.0',
          name: '订单回执',
          startedAt,
          steps: [{ id: 'shot', timestamp: startedAt, operation: 'screenshot' }],
        },
      })
      await page.goto(origin + '/recorder')
      await expect(open).toBeDisabled()
      await open.focus()
      await expect(page.getByRole('tooltip')).toContainText('请先录制或添加操作')
      await page.goto(origin + '/recorder?scriptId=' + script.id + '&version=1')
      await page.getByLabel('脚本名称').fill('订单回执草稿')
      await expect(open).toBeEnabled()
      await expect(open).toBeInViewport()
      await shot('recorder-actions-mobile')
      await open.click()
      await checkDialog('订单回执草稿')
      await expect(dialog).toContainText('接续已有网页')
      await shot('recorder-mobile')
      await page.setViewportSize({ width: 1440, height: 960 })
      await shot('recorder')
      const body = await download('recording', '订单回执草稿')
      assert.deepEqual(Object.keys(body), ['recording'])
      assert.equal(body.recording.steps.length, 1)
      assert.equal(requests.length, 6)
      assert.deepEqual(errors, [])
      console.log(
        'Skill ZIP downloads verified · saved workflow, canvas draft, recorder draft, auth, cancellation, retry and mobile',
      )
    } catch (error) {
      await page.screenshot({ path: out + '/error.png' })
      console.error(page.url(), errors)
      throw error
    } finally {
      await browser.close()
    }
  },
  { browser: true, authToken },
)
