import { chooseOption } from './choose-option.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, expect } from '@playwright/test'
import { launchCdpFixture } from '../tests/fixtures/cdp-browser.mjs'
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
      if (req.url === '/capture') {
        res.end('<!doctype html><title>CDP</title><input aria-label="数量"><button>提交</button>')
        return
      }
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
    page.setDefaultTimeout(7500)
    const steps = page.locator('.react-flow__node[data-id^="step-"]')
    const nodes = page.locator('.react-flow__node')
    const links = page.locator('.react-flow__edge')
    const address = page.getByLabel('页面地址', { exact: true })
    const recorderName = '网页操作验证'
    const capture = async (file) => {
      await page.mouse.move(2, 2)
      await page.waitForTimeout(350)
      await page.screenshot({ path: out + '/' + file + '.png', style: '[data-sonner-toaster]{visibility:hidden}' })
    }
    const addOnLink = async (index, title) => {
      await expect(links).toHaveCount((await steps.count()) + 1)
      const edge = links.nth(index).locator('.react-flow__edge-path')
      await page.waitForTimeout(300)
      const point = await edge.evaluate((path) => {
        const p = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM())
        return { x: p.x, y: p.y }
      })
      await page.mouse.click(point.x, point.y)
      const insert = button('在连线中插入操作')
      await insert.focus()
      await expect(page.getByRole('tooltip')).toContainText('插入')
      await insert.click()
      await page.getByRole('menuitem', { name: title, exact: true }).click()
    }
    try {
      // A cold Vite build is part of test setup. Keep the tighter per-action
      // timeout for controls once the app has loaded.
      await page.goto(origin + '/recorder', { timeout: 30000 })
      await button('开始录制').waitFor()
      await expect(page.getByLabel('起始 URL')).toHaveValue('')
      await expect(nodes).toHaveCount(2)
      await expect(links).toHaveCount(1)
      await page.getByLabel('脚本名称').fill(recorderName)
      await page.getByLabel('起始 URL').fill(initial)
      await button('开始录制').click()
      await expect(page.getByText('正在录制', { exact: true })).toBeVisible({ timeout: 30000 })
      await steps.first().click({ timeout: 30000 })
      await address.fill(initial + 'edited')
      await expect(steps).toHaveCount(2, { timeout: 8000 })
      await expect(address).toHaveValue(initial + 'edited')
      await button('下移步骤 1').click()
      await button('上移步骤 2').click()
      // Keep the stop response pending for longer than one polling interval.
      // The backend has released this session, so another GET would be a 404.
      await page.route(
        '**/browser/recorder/stop',
        async (route) => {
          const response = await route.fetch()
          await page.waitForTimeout(1100)
          await route.fulfill({ response })
        },
        { times: 1 },
      )
      await button('停止录制').click()
      await page.getByText('可继续编辑', { exact: true }).waitFor({ timeout: 30000 })
      await expect.poll(sessions).toBe(baseline)
      await steps.nth(1).click()
      await button('重录步骤 2').click()
      await page.getByRole('dialog').getByRole('radio').first().check({ timeout: 30000 })
      // The final snapshot arrives after Chromium has exited. Check this
      // separately so a slow process shutdown does not hide a stuck dialog.
      const [stopped] = await Promise.all([
        page.waitForResponse('**/browser/recorder/stop', { timeout: 30000 }),
        button('替换此步骤').click(),
      ])
      assert.equal(stopped.status(), 200)
      assert.equal((await stopped.json()).stopped, true)
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect.poll(sessions).toBe(baseline)
      await expect(steps).toHaveCount(2)
      await button('删除步骤 2').click()
      await expect(steps).toHaveCount(1)
      await steps.first().click()
      await expect(address).toHaveValue(initial + 'edited')
      await button('关闭步骤编辑').click()
      await addOnLink(1, '等待')
      await page.getByLabel('等待时间（毫秒）').fill('50')
      await expect(nodes).toHaveCount(4)
      await expect(links).toHaveCount(3)
      await button('关闭步骤编辑').click()
      await page.waitForTimeout(300)
      const source = await steps.nth(1).boundingBox()
      const target = await steps.first().boundingBox()
      await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
      await page.mouse.down()
      await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 })
      await page.mouse.up()
      await expect(steps.first()).toContainText('等待')
      await button('下移步骤 1').click()
      await expect(steps.first()).toContainText('打开网页')
      await button('关闭步骤编辑').click()
      await button('预览与下载').click()
      const script = page.getByLabel('生成的 Playwright 脚本')
      await expect(script).toHaveValue(/edited/)
      for (const format of ['script', 'nodes']) {
        if (format === 'nodes') await button('步骤 JSON').click()
        const [download] = await Promise.all([page.waitForEvent('download'), button('下载生成结果').click()])
        const text = await readFile(await download.path(), 'utf8')
        if (format === 'nodes') {
          const commands = JSON.parse(text)
          assert.equal(commands[0].url, initial + 'edited')
          assert.equal(commands[1].operation, 'wait')
          assert.equal(commands[1].value, 50)
        } else {
          assert.equal(text.match(/page\.goto/g)?.length, 1)
          assert.doesNotMatch(text, /(?:page|browser)\.close\(/)
        }
      }
      await page.keyboard.press('Escape')
      await button('在独立浏览器回放').click()
      await button('确认回放').click()
      await page.getByText(/回放 SUCCESS/).waitFor({ timeout: 30000 })
      await expect.poll(sessions).toBe(baseline)
      await capture('10-recorder')
      await button('保存脚本').click()
      await expect(page.getByText('v1 已保存')).toBeVisible()
      for (const width of [375, 768, 1440]) {
        await page.setViewportSize({ width, height: 960 })
        await expect(page.getByLabel('脚本库')).toBeVisible()
        await expect(page.getByLabel('脚本名称')).toBeVisible()
        await expect(links).toHaveCount(3)
        await capture('10-recorder-' + width)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
      }
      const scriptId = new URL(page.url()).searchParams.get('scriptId')
      assert.ok(scriptId)
      await button('新建脚本').click()
      await expect(steps).toHaveCount(0)
      await chooseOption(page.getByLabel('脚本库'), scriptId)
      await expect(steps).toHaveCount(2)
      await steps.nth(1).click()
      await page.getByLabel('等待时间（毫秒）').fill('75')
      await button('保存脚本').click()
      await expect(page.getByText('v2 已保存')).toBeVisible()
      await button('插入现有工作流').click()
      await chooseOption(page.getByRole('combobox', { name: '录制目标工作流' }), workflow.id)
      await chooseOption(page.getByRole('combobox', { name: '插入位置' }), 'edge:true')
      await expect(page.getByLabel('版本变更预览')).toContainText('保留条件 input != null')
      await button('确认保存新版本').click()
      await page.waitForURL('**/designer/' + workflow.id, { timeout: 10000 })
      const saved = await request('/workflows/' + workflow.id)
      assert.equal(saved.version, 2)
      const inserted = saved.definition.nodes.filter((item) => item.type === 'browser-script')
      assert.equal(inserted.length, 1)
      assert.equal(inserted[0].config.scriptId, scriptId)
      assert.equal(inserted[0].config.scriptVersion, 2)
      const current = await request('/browser/scripts/' + scriptId)
      assert.equal(current.commands[0].url, initial + 'edited')
      assert.equal(current.commands[1].value, 75)
      assert.equal((await request('/browser/scripts/' + scriptId + '?version=1')).commands[1].value, 50)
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
      await page.locator('.react-flow__node').filter({ hasText: recorderName }).waitFor({ timeout: 15000 })
      await capture('11-recorder-designer')
      // Attach to a disposable Chromium profile and preserve it on stop.
      await page.goto(origin + '/recorder')
      const profile = await mkdtemp(join(tmpdir(), 'studio-recorder-'))
      let external
      try {
        const fixture = await launchCdpFixture(profile)
        external = fixture.context
        const { port } = fixture
        const tab = external.pages()[0]
        await tab.goto(initial + 'capture')
        await chooseOption(page.getByLabel('录制方式'), 'cdp')
        await page.getByLabel('CDP 地址').fill('http://127.0.0.1:' + port)
        await expect(page.getByLabel('起始 URL')).toHaveValue('')
        await button('开始录制').click()
        await expect(steps).toHaveCount(1)
        await tab.getByLabel('数量').fill('36')
        await tab.getByRole('button').click()
        await expect(steps).toHaveCount(3)
        await button('停止录制').click()
        await page.getByText('可继续编辑', { exact: true }).waitFor()
        await expect.poll(sessions).toBe(baseline)
        await expect(tab.getByLabel('数量')).toHaveValue('36')
        await steps.nth(1).click()
        await expect(page.getByLabel('输入值')).toHaveValue('36')
        await expect(links).toHaveCount(4)
        await capture('12-recorder-cdp')
        await button('关闭步骤编辑').click()
        await button('新建脚本').click()
        await button('放弃修改').click()
        await chooseOption(page.getByLabel('录制方式'), 'local')
      } finally {
        await external?.close()
        await rm(profile, { recursive: true, force: true })
      }
      // Unmounting the recorder must close its own active Chromium session.
      await button('开始录制').click()
      await expect(page.getByText('正在录制', { exact: true })).toBeVisible({ timeout: 30000 })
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
            cdpPreserved: true,
            dragReorder: true,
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
