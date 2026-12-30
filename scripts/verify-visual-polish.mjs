import { readFile, mkdir } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { chromium, expect } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

// Exercise the opt-out guide. Normal installations have code nodes enabled.
process.env.DSH_WORKFLOW_SANDBOX = 'off'
await verifyUi(async ({ origin, service }) => {
  const out = '.verification/visual-polish'
  await mkdir(out, { recursive: true })
  const definition = JSON.parse(await readFile(new URL('../examples/02-filter-map.json', import.meta.url), 'utf8'))
  definition.name = '上海仓订单汇总'
  definition.category = 'AI 自动化/浏览器'
  definition.nodes.forEach((node, i) => {
    node.name = ['开始', '筛选加急订单', '提取商品标题', '结束'][i]
  })
  const saved = await service.services.workflows.create(definition)
  const browser = await chromium.launch()
  const page = await browser.newPage({
    viewport: { width: 1400, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(10000)
  const button = (name, p = page) => p.getByRole('button', { name, exact: true })
  const tip = page.getByRole('tooltip')
  const shot = async (name) => {
    await page.waitForTimeout(320)
    await page.screenshot({ path: out + '/' + name + '.png', animations: 'disabled' })
  }
  try {
    await page.goto(origin + '/workflows')
    await button('工作流库说明').hover()
    await expect(tip).toContainText('按目录管理')
    await expect(tip).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Escape')
    await expect(tip).toHaveCount(0)
    await button('工作流库说明').focus()
    await expect(tip).toContainText('按目录管理')
    const menu = button('目录操作 AI 自动化/浏览器')
    const highlighted = page.locator('.folder-line[data-selected="true"]')
    await expect(highlighted).toContainText('全部工作流')
    await menu.click()
    await expect(highlighted).toContainText('浏览器')
    await expect(highlighted).toHaveCount(1)
    await page.mouse.move(0, 0)
    await shot('menu')
    await page.keyboard.press('Escape')
    await expect(highlighted).toContainText('全部工作流')
    await button('打开目录 AI 自动化/浏览器').click()
    await expect(highlighted).toContainText('浏览器')
    await button('目录操作 AI 自动化').click()
    await expect(highlighted.locator('.folder-choose')).toHaveAttribute('aria-label', '打开目录 AI 自动化')
    await page.keyboard.press('Escape')
    await expect(highlighted).toContainText('浏览器')
    await page.goto(origin + '/designer/' + saved.id)
    await page.getByPlaceholder('搜索节点', { exact: true }).fill('JavaScript')
    const js = button('如何启用JavaScript 脚本')
    await js.focus()
    await expect(tip).toContainText('已关闭代码执行')
    await expect(tip).not.toContainText('Adapter')
    await js.press('Enter')
    const guide = page.getByRole('dialog', { name: '启用JavaScript 脚本' })
    await expect(guide).toContainText('WebAssembly')
    await page.mouse.move(2, 2)
    await shot('enable')
    await button('PowerShell', guide).click()
    await button('复制沙箱命令').click()
    assert.match(await page.evaluate(() => navigator.clipboard.readText()), /\$env:DSH_WORKFLOW_SANDBOX/)
    await button('重新检测并添加').click()
    await expect(guide.getByRole('status')).toContainText('仍未启用')
    await expect(page.locator('.react-flow__node')).toHaveCount(4)
    await button('改用数据转换').click()
    await expect(page.locator('.react-flow__node')).toHaveCount(5)
    await button('撤销').click()
    await expect(page.locator('.react-flow__node')).toHaveCount(4)
    await page.getByPlaceholder('搜索节点', { exact: true }).fill('模型对话')
    await button('如何启用模型对话').click()
    await expect(page.getByRole('dialog')).toContainText('dsh-agent-bridge')
    await page.keyboard.press('Escape')
    await page.evaluate(({ id, version, definition }) => {
      definition.nodes.push({
        ...definition.nodes[1],
        id: 'stage-0',
        name: '核对库存',
        position: { x: 260, y: 340 },
      })
      localStorage.setItem('dsh:designer:v2:' + id, JSON.stringify({ definition, version }))
    }, saved)
    await page.reload()
    const notice = page.getByRole('group', { name: '画布检查' })
    await expect(notice).toContainText('「核对库存」未连接')
    await button('手动保存').click()
    await expect(page.locator('.react-flow__node[data-id="stage-0"]')).toHaveClass(/selected/)
    await expect(page.getByText('Node "stage-0" is isolated')).toHaveCount(0)
    await shot('isolation')
    await button('删除未连接节点').click()
    await expect(notice).toHaveCount(0)
    await button('撤销').click()
    await expect(notice).toContainText('「核对库存」未连接')
    // Verify the real card render path. This draft never invokes a model.
    await page.evaluate(({ id, version, definition }) => {
      const [start, first, second, end] = definition.nodes
      definition.nodes = [
        start,
        { ...first, type: 'agent', config: { agent: 'Claude Code' }, name: '整理订单' },
        { ...second, type: 'agent', config: { agent: 'Codex' }, name: '检查库存' },
        {
          ...second,
          type: 'agent',
          id: 'dsh-reviewer',
          config: { agent: 'DSH' },
          name: '生成报告',
          position: { x: 420, y: 340 },
        },
        end,
      ]
      localStorage.setItem('dsh:designer:v2:' + id, JSON.stringify({ definition, version }))
    }, saved)
    await page.reload()
    for (const client of ['claude', 'codex', 'dsh'])
      await expect(page.locator('.graph-card svg[data-agent="' + client + '"]')).toHaveCount(1)
    await page.setViewportSize({ width: 375, height: 750 })
    await page.goto(origin + '/designer/new')
    await button('展开节点库').first().click()
    await page.getByPlaceholder('搜索节点', { exact: true }).fill('Python')
    await button('如何启用Python 脚本').click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('WebAssembly')
    await shot('mobile')
    assert.ok(await dialog.evaluate((e) => e.scrollWidth <= e.clientWidth))
    await page.goto(origin + '/credentials')
    await button('添加凭据').click()
    await button('凭据类型说明').focus()
    await expect(tip).toContainText('X-API-Key')
    await expect(tip).toBeInViewport({ ratio: 1 })
    await page.goto(origin + '/recorder')
    await button('录制与编辑说明').hover()
    await expect(tip).toContainText('选择连线插入操作')
    await expect(tip).toBeInViewport({ ratio: 1 })
    const touch = await browser.newPage({ hasTouch: true, viewport: { width: 375, height: 700 } })
    await touch.goto(origin + '/workflows')
    await button('工作流库说明', touch).tap()
    await expect(touch.getByRole('tooltip')).toContainText('按目录管理')
    await touch.touchscreen.tap(340, 340)
    await expect(touch.getByRole('tooltip')).toHaveCount(0)
    assert.deepEqual(errors, [])
    console.log(
      'UI polish passed · menu context, pointer/keyboard/touch tips, agent marks, activation, recovery and mobile',
    )
  } catch (e) {
    await shot('error')
    throw e
  } finally {
    await browser.close()
  }
})
