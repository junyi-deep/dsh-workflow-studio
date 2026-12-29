// Exercise both composer surfaces, the real service and DSH model adapter, with a local streaming model.
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { createDshCopilotServices, createDshModelAdapter } from '../dsh/adapters.js'
import { verifyUi } from './ui-verification-server.mjs'

const out = '.verification/copilot'
await mkdir(out, { recursive: true })
const calls = []
const ctx = {
  llm: {
    listProviders: () => [{ id: 'fixture' }],
    listModels: async () => [{ id: 'local' }],
    async *stream({ system, messages }) {
      const request = JSON.parse(messages[0].content[0].text)
      calls.push(request)
      assert.match(system, /Library references are read-only/)
      if (request.request.includes('校准订单示例')) {
        const fixed = request.request.includes('隔离测试诊断')
        const definition = {
          ...request.workflow,
          exampleInput: fixed ? [{ title: '出库', priority: 6 }] : { title: '出库' },
        }
        yield {
          type: 'text-delta',
          text: JSON.stringify({ definition, summary: fixed ? '已改为数组输入' : '准备测试示例' }),
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const answer = system.includes('No actions')
        ? '只保留优先级大于 3 的订单，下一步提取标题。'
        : system.startsWith('Explain')
          ? '工作流先筛选再映射。'
          : JSON.stringify({
              summary: '已生成名称修改建议',
              actions: [
                { tool: 'update_workflow', changes: { name: '每日订单复核' } },
                { tool: 'validate_workflow' },
              ],
            })
      yield { type: 'text-delta', text: answer }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  },
}
const dsh = {
  available: false,
  listModels: () => [],
  listAgents: () => [],
  listSkills: () => [],
  copilot: createDshCopilotServices(ctx, createDshModelAdapter(ctx)),
}
await verifyUi(
  async ({ origin, service }) => {
    const definition = JSON.parse(
      await readFile(new URL('../examples/02-filter-map.json', import.meta.url), 'utf8'),
    )
    definition.name = '订单优先级筛选'
    definition.nodes.forEach((n, i) => {
      n.name = ['开始', '筛选高优先级订单', '提取标题', '结束'][i]
    })
    definition.exampleInput[0].password = 'TEST_PRIVATE_MARKER'
    const saved = await service.services.workflows.create(definition)
    await service.services.workflows.create({ ...definition, name: '每日库存核对' })
    const browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1390, height: 900 } })
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    const input = page.getByLabel('描述工作流需求')
    const button = (name) => page.getByRole('button', { name, exact: true })
    const menu = page.getByRole('listbox', { name: '搜索工作流和节点' })
    const option = (text) => menu.getByRole('option').filter({ hasText: text })
    const shoot = async (name) => {
      await page.mouse.move(1, 1)
      await page.waitForTimeout(320)
      await page.screenshot({ path: out + '/' + name + '.png' })
    }
    const append = async (text) => {
      await input.focus()
      await input.press('End')
      await page.keyboard.insertText(text)
    }
    try {
      await page.route(
        '**/api/copilot/library',
        (route) =>
          route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'Route not found' } } }),
        { times: 1 },
      )
      await page.goto(origin + '/copilot')
      await expect(page).toHaveURL(/designer\/new\?assistant=1/)
      await expect(page.getByRole('link', { name: 'AI Copilot' })).toHaveCount(0)
      await input.fill('abc@example.org')
      await expect(menu).toHaveCount(0)
      await button('引用工作流或节点').focus()
      await expect(page.getByRole('tooltip')).toContainText('快速搜索')
      await input.fill('对比 @订单')
      await option('订单优先级筛选').first().waitFor()
      await shoot('mentions')
      await input.press('ArrowDown')
      await expect(menu.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true')
      await input.press('ArrowUp')
      await input.press('Enter')
      await button('移除引用 订单优先级筛选').waitFor()
      await expect(page.getByText('Route not found')).toHaveCount(0)
      await append('和 @筛选高')
      await button('已保存节点').click()
      await option(/订单优先级筛选/).click()
      await append('以及 @browser-script')
      await button('节点类型').click()
      await option('browser-script').first().waitFor()
      await input.press('Tab')
      await append('，解释筛选条件')
      await button('仅分析').click()
      await input.press('Control+Enter')
      await page.getByText('只保留优先级大于 3 的订单，下一步提取标题。').waitFor()
      await expect(button('确认应用')).toHaveCount(0)
      const first = calls[0]
      assert.equal(first.workflow, undefined)
      assert.equal(first.references[0].definition.name, definition.name)
      assert.equal(first.references[1].node.config.condition, 'item.priority > 3')
      assert.equal(first.references[1].workflowId, saved.id)
      assert.equal(first.references[1].neighbors.length, 2)
      assert.equal(first.references[2].type, 'browser-script')
      assert.ok(first.references[2].configSchema)
      assert.ok(!JSON.stringify(first).includes('TEST_PRIVATE_MARKER'))
      await button('移除引用 筛选高优先级订单').click()
      await button('仅分析').click()
      await page.goto(origin + '/copilot?workflowId=' + saved.id)
      await input.fill('将目标改名为每日订单复核')
      await expect(input).toHaveValue('将目标改名为每日订单复核')
      await button('解释流程').click()
      await page.getByText('工作流先筛选再映射。').waitFor()
      await expect(input).toHaveValue('将目标改名为每日订单复核')
      await button('发送').click()
      await button('应用到画布').waitFor()
      await page.getByText(/隔离试跑通过/).waitFor()
      assert.equal(calls.at(-1).workflow.name, definition.name)
      assert.equal((await service.services.workflows.get(saved.id)).version, 1)
      await button('取消提案').click()
      await page.setViewportSize({ width: 375, height: 760 })
      await button('引用工作流或节点').click()
      await menu.waitFor()
      await option(/库存核对/)
        .first()
        .waitFor()
      await shoot('mobile')
      const r = await page.locator('.mention-menu').boundingBox()
      assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.width <= 375 && r.y + r.height <= 760)
      await input.press('Escape')
      await expect(menu).toHaveCount(0)
      await page.setViewportSize({ width: 1390, height: 900 })
      await page.goto(origin + '/designer/' + saved.id)
      const original = page.getByLabel('工作流名称', { exact: true })
      await expect(original).toHaveValue(definition.name)
      await original.fill('原始草稿')
      await button('AI 助手').click()
      await input.fill('请结合 @')
      await option(/当前画布.*filter/).waitFor()
      await shoot('designer')
      await option(/当前画布.*filter/).click()
      await input.pressSequentially('之后调整名称')
      await expect(input).toHaveValue('请结合 @筛选高优先级订单 [filter] 之后调整名称')
      await button('发送').click()
      await button('应用到画布').waitFor()
      assert.equal(calls.at(-1).workflow.name, '原始草稿')
      assert.equal(calls.at(-1).references[0].source, 'current')
      assert.equal(calls.at(-1).references[0].node.id, 'filter')
      await expect(page.locator('.proposal-canvas .react-flow__node')).toHaveCount(4)
      await button('展开提案预览').focus()
      await expect(page.getByRole('tooltip')).toContainText('在大窗口查看提案画布')
      await button('展开提案预览').press('Enter')
      const dialog = page.getByRole('dialog')
      await dialog.waitFor()
      await dialog.getByRole('button', { name: '缩小提案画布' }).click()
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await expect(original).toHaveValue('原始草稿')
      await button('应用到画布').click()
      await expect(original).toHaveValue('每日订单复核')
      await button('撤销').click()
      await expect(original).toHaveValue('原始草稿')
      assert.equal((await service.services.workflows.get(saved.id)).version, 1)
      const previous = calls.length
      await input.fill('校准订单示例')
      await button('发送').click()
      await page.getByText(/已自动修复一次.*隔离试跑通过/).waitFor()
      assert.equal(calls.length, previous + 2)
      assert.match(calls.at(-1).request, /试跑失败/)
      await page.getByText('试跑输出').click()
      await page.getByText(/出库/).first().waitFor()
      await shoot('repair')
      await button('取消提案').click()
      assert.equal((await service.services.workflows.get(saved.id)).version, 1)
      assert.deepEqual(errors, [])
      console.log('Copilot @ search, DSH model payloads, analysis, targeting, draft preview and undo passed.')
    } catch (error) {
      await shoot('failure')
      console.error(errors, calls.length, (await page.locator('body').innerText()).slice(-420))
      throw error
    } finally {
      await browser.close()
    }
  },
  { dsh },
)
