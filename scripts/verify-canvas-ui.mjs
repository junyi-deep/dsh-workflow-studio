import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

await verifyUi(async ({ origin }) => {
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(15000)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const count = async (n, e) =>
    page.waitForFunction(
      ([n, e]) =>
        document.querySelectorAll('.react-flow__node').length === n &&
        document.querySelectorAll('.react-flow__edge').length === e,
      [n, e],
    )
  const choose = async (name) => {
    const input = page.getByPlaceholder('搜索节点名称或类型…')
    await input.fill(name)
    await page.getByRole('option', { name, exact: true }).waitFor()
    await input.press('Enter')
    await input.waitFor({ state: 'hidden' })
  }
  try {
    await page.goto(origin + '/designer/new')
    await button('添加手动触发').click()
    await count(1, 0)
    await button('关闭面板').click()
    await page.waitForTimeout(400)
    const card = page.locator('.react-flow__node').first()
    const drag = async (source, dx, dy) => {
      const box = await source.boundingBox()
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + dx, y + dy, { steps: 15 })
      await page.mouse.up()
    }
    const position = () => card.evaluate((e) => e.style.transform)
    const start = await position()
    await drag(card, -102, -64)
    assert.notEqual(start, await position())
    await button('撤销').click()
    assert.equal(start, await position())
    await drag(card.locator('.react-flow__handle.source'), 172, 18)
    await page.getByRole('dialog', { name: '连接下一步' }).waitFor()
    assert.equal(await page.getByRole('option', { name: '手动触发', exact: true }).count(), 0)
    await choose('模板渲染')
    await count(2, 1)
    await page.waitForTimeout(400)
    const pulse = page.locator('.flow-pulse').first()
    const offset = () => pulse.evaluate((e) => getComputedStyle(e).strokeDashoffset)
    const value = await offset()
    await page.waitForTimeout(150)
    assert.notEqual(value, await offset())
    await button('连线流光').click()
    assert.equal(await pulse.evaluate((e) => getComputedStyle(e).display), 'none')
    await button('连线流光').click()
    const middle = await page
      .locator('.react-flow__edge-path')
      .first()
      .evaluate((path) => {
        const point = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM())
        return [point.x, point.y]
      })
    await page.mouse.click(...middle)
    await page.getByLabel('连线条件').fill('input.ok == true')
    await button('插入节点').click()
    await choose('延时')
    await count(3, 2)
    await page.waitForTimeout(300)
    await button('撤销').click()
    await count(2, 1)
    await button('重做').click()
    await count(3, 2)
    const download = page.waitForEvent('download')
    await button('导出工作流').click()
    const { readFile } = await import('node:fs/promises')
    const workflow = JSON.parse(await readFile(await (await download).path(), 'utf8'))
    const delay = workflow.nodes.find((n) => n.type === 'delay')
    assert.equal(workflow.edges.find((e) => e.target === delay.id).condition, 'input.ok == true')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+c')
    await page.keyboard.press('ControlOrMeta+v')
    await count(6, 4)
    await page.keyboard.press('Backspace')
    await count(3, 2)
    await button('画布锁定').click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await count(3, 2)
    await button('画布锁定').click()
    await page.keyboard.press('Escape')
    await page.keyboard.press('a')
    await choose('结束')
    await count(4, 2)
    assert.deepEqual(errors, [])
    console.log('Canvas drag, undo, compatible insert, flow pulses, split, keyboard, lock passed.')
    await page.goto(origin + '/designer/new?draft=session-test')
    await button('添加手动触发').click()
    const original = page.getByLabel('工作流名称', { exact: true })
    await original.fill('原始草稿')
    await button('AI 助手').click()
    await button('DSH 会话').click()
    await button('粘贴提案').click()
    const response = page.getByLabel('会话提案 JSON')
    await response.fill('{"actions":[{"tool":"run_workflow"}]}')
    await button('校验提案').click()
    await page.getByText(/会话返回的操作未通过校验/).waitFor()
    assert.equal(await button('应用到画布').count(), 0)
    const proposal = {
      summary: '审阅来自会话的改名建议',
      actions: [{ tool: 'update_workflow', changes: { name: '审阅后改名' } }, { tool: 'validate_workflow' }],
    }
    await response.fill(['```json', JSON.stringify(proposal), '```'].join('\n'))
    await button('校验提案').click()
    await button('应用到画布').waitFor()
    assert.equal(await original.inputValue(), '原始草稿')
    await button('应用到画布').click()
    await page.waitForFunction(() => document.querySelector('[aria-label="工作流名称"]').value === '审阅后改名')
    await button('撤销').click()
    assert.equal(await original.inputValue(), '原始草稿')
    assert.deepEqual(errors, [])
    console.log('Pasted proposals reject unsupported commands, preview, apply to draft and undo without a model.')
  } finally {
    await browser.close()
  }
})
