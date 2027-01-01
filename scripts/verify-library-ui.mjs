import { chooseOption } from './choose-option.mjs'
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

// This scenario deliberately writes more than 100 records. Always use an
// in-memory Studio instance, even if the caller has a DSH_UI_ORIGIN.
await verifyUi(async ({ origin, target }) => {
  const out =
    process.env.DSH_LIBRARY_VERIFICATION_DIR ?? new URL('../.verification/ui-real/', import.meta.url).pathname
  await mkdir(out, { recursive: true })
  async function api(path, method = 'GET', body) {
    const response = await fetch(target + '/api' + path, {
      method,
      headers: { 'x-studio-csrf': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new Error(await response.text())
    if (response.status !== 204) return response.json()
  }
  const create = (definition) => api('/workflows', 'POST', { definition })
  const node = (id, type, x, config = {}) => ({ id, type, name: id, position: { x, y: 50 }, config })
  const manual = node('start', 'manual-trigger', 0)
  const end = node('done', 'end', 550)
  const simple = { nodes: [manual, end], edges: [{ id: 'end', source: 'start', target: 'done' }] }
  const slow = await create({
    name: '库存核对',
    nodes: [manual, node('hold', 'delay', 270, { ms: 60000 }), end],
    edges: [
      { id: 'delay', source: 'start', target: 'hold' },
      { id: 'end', source: 'hold', target: 'done' },
    ],
  })
  const primary = await create({
    name: '订单同步',
    category: '销售',
    tags: ['日报'],
    exampleInput: { order: 12 },
    nodes: [
      manual,
      { ...node('event', 'event-trigger', 0, { event: 'order-created' }), position: { x: 0, y: 230 } },
      end,
    ],
    edges: [...simple.edges, { id: 'event-end', source: 'event', target: 'done' }],
  })
  const name = (n) => '归档处理 ' + String(n).padStart(3, '0')
  for (let n = 1; n <= 105; n++)
    await create({ ...simple, name: name(n), category: '财务', tags: n === 1 ? ['日报'] : ['归档'] })
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 930 } })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('response', (res) => {
    if (res.status() >= 400) errors.push(res.status() + ' ' + res.url())
  })
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const row = (name) =>
    page.locator('.library-list .studio-table').filter({ has: page.getByText(name, { exact: true }) })
  const listRows = page.locator('.studio-table:not(.header)')
  const pager = page.locator('.pager')
  const label = (text) => page.getByLabel(text, { exact: true })
  const search = (name) => label('搜索工作流').fill(name)
  const menu = async (name, item) => {
    await button('更多操作', row(name)).click()
    await page.getByRole('menuitem', { name: item, exact: true }).click()
  }
  const layout = async (name) => {
    for (const width of [1440, 768, 375]) {
      await page.setViewportSize({ width, height: 930 })
      await page.evaluate(() => {
        for (const el of document.querySelectorAll('.studio-page, .batch-rows')) el.scrollTop = 0
      })
      await page.waitForTimeout(150)
      await page.screenshot({ path: out + '/' + name + '-' + width + '.png' })
      const overflow = await page.evaluate(() =>
        [document.documentElement, ...document.querySelectorAll('.studio-page,.studio-table,[role=dialog]')]
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => [el.className, el.clientWidth, el.scrollWidth]),
      )
      assert.deepEqual(overflow, [], name + ' ' + width + ' ' + JSON.stringify(overflow.slice(0, 3)))
    }
    await page.setViewportSize({ width: 1440, height: 930 })
  }
  try {
    await page.goto(origin + '/workflows')
    await expect(pager).toContainText('共 107 条')
    await expect(listRows).toHaveCount(15)
    await button('打开目录 财务').click()
    await expect(pager).toContainText('共 105 条')
    await label('筛选标签').fill('日报')
    await expect(pager).toContainText('共 1 条')
    await expect(row(name(1))).toBeVisible()
    await label('筛选标签').fill('')
    await chooseOption(label('排序方式'), 'name')
    await button('降序').click()
    await expect(listRows.first()).toContainText(name(1))
    for (let i = 2; i <= 7; i++) {
      await button('下一页').click()
      await expect(pager).toContainText(i + ' / 7')
      await expect(listRows.last()).toContainText(name(i * 15))
    }
    await expect(button('下一页')).toBeDisabled()
    await button('上一页').click()
    await expect(listRows.last()).toContainText(name(90))
    await layout('library')
    await button('全部工作流').click()
    await search('订单同步')
    await menu('订单同步', '启用自动触发')
    await button('确认启用').click()
    await expect(row('订单同步')).toContainText('已启用')
    await button('收藏工作流', row('订单同步')).click()
    await expect(button('取消收藏', row('订单同步'))).toBeVisible()
    const marked = await api('/workflows/' + primary.id)
    assert(marked.definition.favorite)
    assert(marked.enabled)
    assert.equal(marked.version, 1)
    await button('收藏').click()
    await search('')
    await expect(pager).toContainText('共 1 条')
    await expect(row('订单同步')).toContainText('已启用')
    await menu('订单同步', '复制工作流')
    await page.getByText('已复制为未启用的工作流').waitFor()
    await search('订单同步')
    await button('收藏').click()
    await expect(row('订单同步 副本')).toContainText('未启用')
    const copy = (await api('/workflows?search=' + encodeURIComponent('订单同步 副本'))).items[0]
    assert(copy.id !== primary.id && !copy.enabled && !copy.definition.favorite)
    const [download] = await Promise.all([page.waitForEvent('download'), menu('订单同步', '导出 JSON')])
    const exported = await readFile(await download.path())
    assert.equal(JSON.parse(exported).name, '订单同步')
    await label('导入工作流文件').setInputFiles({
      name: 'workflow.json',
      mimeType: 'application/json',
      buffer: exported,
    })
    await page.waitForURL(/\/designer\/new\?draft=/)
    await expect(label('工作流名称')).toHaveValue('订单同步')
    await expect(page.locator('.react-flow__node')).toHaveCount(3)
    assert.equal((await api('/workflows')).total, 108)
    await page.goto(origin + '/workflows')
    await search('订单同步 副本')
    await button('运行', row('订单同步 副本')).click()
    await expect(dialog.getByLabel('输入 JSON', { exact: true })).toHaveValue(/12/)
    await dialog.getByLabel('输入 JSON', { exact: true }).fill('{')
    await button('开始运行').click()
    await expect(dialog.getByRole('alert')).toContainText('JSON')
    await dialog.getByLabel('输入 JSON', { exact: true }).fill('{"order":456}')
    await dialog.getByText('高级设置', {exact:true}).click()
    await dialog.getByLabel('优先级').fill('9')
    await button('开始运行').click()
    await page.waitForURL(/\/executions\/[\w-]+$/)
    const runUrl = '/runs/' + page.url().split('/').at(-1)
    await expect.poll(async () => (await api(runUrl)).state).toBe('SUCCESS')
    const run = await api(runUrl)
    assert.deepEqual(run.input, { order: 456 })
    assert.equal(run.priority, 9)
    assert.equal(run.triggerNodeId, 'start')
    await page.goto(origin + '/workflows')
    await search('订单同步 副本')
    // Reproduce cancelling while the originating menu is still fading out.
    // The dialog must block background clicks only while it is open.
    const exiting = '[data-slot="dropdown-menu-content"][data-state="closed"]'
    const holdExit = await page.addStyleTag({ content: exiting + '{animation-play-state:paused!important}' })
    await menu('订单同步 副本', '删除工作流')
    await expect(dialog).toContainText('1 条执行记录及日志、0 个计划')
    await expect(page.locator('body')).toHaveCSS('pointer-events', 'none')
    await button('取消', dialog).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.locator(exiting)).toHaveCount(1)
    await holdExit.evaluate((style) => style.remove())
    await expect(page.locator(exiting)).toHaveCount(0)
    await expect(page.locator('body')).not.toHaveCSS('pointer-events', 'none')
    await expect(button('更多操作', row('订单同步 副本'))).toBeFocused()
    await expect(row('订单同步 副本')).toBeVisible()
    await menu('订单同步 副本', '删除工作流')
    await button('永久删除', dialog).click()
    await expect(pager).toContainText('共 0 条')
    assert.equal((await api('/workflows')).total, 107)
    await search('库存核对')
    await label('选择 库存核对').check()
    await button('批量运行').click()
    const rows = dialog.locator('.batch-row')
    const first = dialog.getByRole('combobox', { name: '第 1 项工作流' })
    await expect(first).toHaveAttribute('data-value', slow.id)
    await first.click()
    await expect(page.locator('.choice-list [role="option"]')).toHaveCount(108)
    await page.keyboard.press('Escape')
    await dialog.getByLabel('并发上限').fill('1')
    await button('复制此项', dialog).click()
    await button('添加一项', dialog).click()
    await chooseOption(dialog.getByRole('combobox', { name: '第 3 项工作流' }), primary.id)
    for (const [i, priority] of [-4, 25, 0].entries()) {
      await rows.nth(i).getByLabel('优先级').fill(String(priority))
      await rows
        .nth(i)
        .getByLabel('输入 JSON')
        .fill(JSON.stringify({ index: i }))
    }
    await layout('library-batch')
    // A concurrent edit makes just the third submission stale.
    await api('/workflows/' + primary.id, 'PATCH', {
      definition: { ...marked.definition, description: '版本已更新' },
      expectedVersion: 1,
    })
    await button('提交批次').click()
    await expect(dialog).toContainText('已接收 2 项，提交失败 1 项')
    await button('修改并重试失败项').click()
    await expect(rows).toHaveCount(1)
    await expect(rows.first().getByLabel('输入 JSON')).toHaveValue('{"index":2}')
    await chooseOption(first, slow.id)
    await rows.first().getByLabel('输入 JSON').fill('{"index":2}')
    await button('提交批次').click()
    await expect(dialog).toContainText('已接收 1 项，提交失败 0 项')
    await button('查看批次').click()
    await expect(pager).toContainText('共 1 条')
    const allRuns = async () =>
      (await api('/runs?workflowId=' + slow.id)).items.sort((a, b) => a.input.index - b.input.index)
    const submitted = await allRuns()
    assert.deepEqual(
      submitted.map((r) => [r.input.index, r.priority, r.state]),
      [
        [0, -4, 'QUEUED'],
        [1, 25, 'RUNNING'],
        [2, 0, 'RUNNING'],
      ],
    )
    assert.equal(submitted[0].batchId, submitted[1].batchId)
    assert.notEqual(submitted[0].batchId, submitted[2].batchId)
    await button('停止全部活动任务').click()
    await expect(dialog).toContainText('停止 1 项执行')
    await button('确认停止').click()
    await expect(listRows.first()).toContainText('已取消')
    await button('重置筛选').click()
    await expect(pager).toContainText('共 3 条')
    await chooseOption(label('选择工作流'), slow.id)
    await page.waitForURL('**/executions?workflowId=' + slow.id)
    await chooseOption(label('执行状态'), 'active')
    await expect(pager).toContainText('共 2 条')
    await layout('library-executions')
    await button('停止全部活动任务').click()
    await expect(dialog).toContainText('停止 2 项执行')
    await button('确认停止').click()
    await expect(pager).toContainText('共 0 条')
    await chooseOption(label('执行状态'), 'CANCELLED')
    await expect(pager).toContainText('共 3 条')
    assert((await allRuns()).every((r) => r.state === 'CANCELLED'))
    assert.deepEqual(errors, [])
    console.log(
      'PASS 107 workflows, 7 pages, filters, activation and bookmark, clone, export/import, run, delete impact, repeated workflow, priorities, concurrency, partial retry, scoped cancellation, mobile layouts',
    )
  } catch (error) {
    console.error(page.url(), errors, (await page.locator('body').innerText()).slice(-270))
    await page.screenshot({ path: out + '/library-failure.png' }).catch(() => {})
    throw error
  } finally {
    await browser.close()
  }
})
