// This suite always starts fresh loopback servers. It never accesses an
// existing Studio instance, a host model or a user-owned browser context.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

const authToken = randomBytes(24).toString('base64url')
const out = resolve(process.env.DSH_WORKBENCH_SHOTS ?? '.verification/ui-auth')
await mkdir(out, { recursive: true })

function flow(name, nodes) {
  return {
    name,
    nodes: nodes.map(([id, type, name, config = {}], i) => ({
      id,
      type,
      name,
      config,
      position: { x: i * 270, y: 50 },
    })),
    edges: nodes.slice(1).map(([target], index) => ({ id: 'e' + index, source: nodes[index][0], target })),
  }
}
const proposed = flow('本地订单摘要', [
  ['start', 'manual-trigger', '开始'],
  ['summary', 'template', '整理摘要', { template: '{{input.name}}' }],
  ['end', 'end', '完成'],
])
const dsh = {
  available: false,
  listModels: () => [],
  listAgents: () => [],
  listSkills: () => [],
  copilot: {
    generate: () => ({ definition: proposed, summary: '生成了订单摘要提案。' }),
    modify: ({ workflow }) => ({ definition: { ...workflow, name: '每日订单摘要' }, summary: '名称已修改。' }),
    explain: () => ({ explanation: '工作流从输入中整理订单摘要。', suggestions: [] }),
  },
}
await verifyUi(
  async ({ origin, service }) => {
    const browser = await chromium.launch({ headless: true })
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
    page.setDefaultTimeout(12000)
    const errors = []
    const responses = []
    const events = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('websocket', (socket) => {
      if (!socket.url().includes('/api/events')) return
      if (socket.url().includes('?') || socket.url().includes(authToken)) errors.push('Token appeared in websocket URL')
      socket.on('framereceived', ({ payload }) => events.push(JSON.parse(String(payload))))
    })
    page.on('response', (response) => {
      if (response.url().includes(authToken)) errors.push('Token appeared in HTTP URL')
      if (response.url().includes('/api/')) responses.push({ url: response.url(), status: response.status() })
    })
    const button = (name) => page.getByRole('button', { name, exact: true })
    try {
      await page.goto(origin)
      const prompt = page.getByRole('dialog', { name: '连接工作流服务' })
      await prompt.waitFor()
      assert.ok(responses.some((r) => r.status === 401))
      await page.screenshot({ path: resolve(out, 'auth-prompt.png') })
      await prompt.getByLabel('访问令牌').fill('invalid-test-value')
      await button('连接').click()
      await prompt.getByRole('alert').waitFor()
      await prompt.getByLabel('访问令牌').fill(authToken)
      await button('连接').click()
      await prompt.waitFor({ state: 'hidden' })
      await page.getByText('实时更新已连接', { exact: true }).waitFor()
      assert.ok(responses.some((r) => r.url.endsWith('/api/capabilities') && r.status === 200))
      assert.ok(events.some((e) => e.type === 'ready'))
      console.log(
        'Authenticated UI accepted the temporary token after rejecting an invalid token and connected to WebSocket.',
      )
      const headers = { authorization: 'Bearer ' + authToken, 'x-studio-csrf': '1' }
      const definition = flow('本机浏览器截图', [
        ['start', 'manual-trigger', '开始'],
        ['open', 'browser-navigate', '打开工作台', { url: origin }],
        ['shot', 'browser-screenshot', '保存截图', { value: { path: 'local-ui.png' } }],
        ['end', 'end', '完成'],
      ])
      const url = origin + '/api/'
      const create = await page.request.post(url + 'workflows', { headers, data: { definition } })
      assert.equal(create.status(), 201)
      const workflow = await create.json()
      const launch = await page.request.post(url + 'workflows/' + workflow.id + '/run', {
        headers,
        data: { expectedVersion: workflow.version, confirmRisk: true },
      })
      assert.equal(launch.status(), 202)
      const { id } = await launch.json()
      const run = await service.engine.waitForRun(id)
      assert.equal(run.state, 'SUCCESS', run.error)
      for (let i = 0; i < 100 && !events.some((event) => event.runId === id && event.payload?.state === 'SUCCESS'); i++)
        await page.waitForTimeout(20)
      assert.ok(events.some((event) => event.runId === id && event.payload?.state === 'SUCCESS'))
      const node = run.nodes.find((n) => n.nodeId === 'shot')
      const shot = 'runs/' + id + '/nodes/' + node.id + '/screenshot'
      assert.equal((await page.request.get(url + shot)).status(), 401)
      await page.goto(origin + '/executions/' + id)
      await page.locator('.react-flow__node').filter({ hasText: '保存截图' }).click()
      const image = page.getByRole('img', { name: 'shot 浏览器截图' })
      await image.waitFor()
      await image.evaluate((element) => element.decode())
      assert.ok(await image.evaluate((element) => element.src.startsWith('blob:') && element.naturalWidth > 0))
      assert.ok(responses.some((r) => r.url === url + shot && r.status === 200))
      await page.screenshot({ path: resolve(out, 'auth-screenshot.png') })
      console.log(
        'Authenticated WebSocket delivered a terminal event. Screenshot returned 401 without token and rendered from an authorized blob URL.',
      )
      await page.goto(origin + '/copilot')
      const input = page.getByLabel('描述工作流需求')
      const submit = async (text) => {
        await input.fill(text)
        await button('发送').click()
        await button('确认应用').waitFor()
      }
      await submit('生成订单摘要')
      await page.getByText('生成了订单摘要提案。', { exact: true }).waitFor()
      await button('取消提案').click()
      assert.equal((await service.services.stats()).workflows, 1)
      await submit('请重新生成')
      await submit('改名为每日订单摘要')
      await page.getByText('名称已修改。', { exact: true }).waitFor()
      assert.equal((await service.services.stats()).workflows, 1)
      await page.screenshot({ path: resolve(out, 'copilot-proposal.png') })
      await button('确认应用').click()
      await page.getByRole('link', { name: '在画布打开' }).waitFor()
      assert.equal((await service.services.stats()).workflows, 2)
      const record = (
        await service.services.workflows.list({
          sort: 'name',
          order: 'asc',
          search: '每日订单摘要',
          page: 1,
          pageSize: 20,
        })
      ).items[0]
      assert.equal(record.version, 1)
      assert.equal(record.enabled, false)
      await button('解释流程').click()
      await page.getByText('工作流从输入中整理订单摘要。', { exact: true }).waitFor()
      await button('撤销应用').click()
      await button('确认删除未使用的新工作流').click()
      await page.waitForFunction(() => location.search === '')
      assert.equal((await service.services.stats()).workflows, 1)
      assert.deepEqual(errors, [])
      console.log(
        'Local Copilot UI cancellation, iterative revision, preview, one confirmed creation, explanation and safe undo passed.',
      )
    } catch (error) {
      await page.screenshot({ path: resolve(out, 'failure.png') })
      console.log('Last UI responses', responses.slice(-8))
      throw error
    } finally {
      await browser.close()
    }
  },
  { browser: true, authToken, dsh },
)
