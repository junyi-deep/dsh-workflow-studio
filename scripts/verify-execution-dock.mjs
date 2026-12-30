import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

const out = process.env.DSH_WORKBENCH_SHOTS || '.verification/execution-dock'
await mkdir(out, { recursive: true })
const definition = JSON.parse(await readFile(new URL('../examples/03-loop-items.json', import.meta.url), 'utf8'))

await verifyUi(async ({ origin }) => {
  const request = async (path, body) => {
    const response = await fetch(
      origin + '/api' + path,
      body
        ? {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-studio-csrf': '1' },
            body: JSON.stringify(body),
          }
        : {},
    )
    if (!response.ok) throw new Error(await response.text())
    return await response.json()
  }
  const workflow = await request('/workflows', { definition })
  const started = await request('/workflows/' + workflow.id + '/run', {
    expectedVersion: workflow.version,
    input: definition.exampleInput,
  })
  await expect.poll(async () => (await request('/runs/' + started.id)).state).toBe('SUCCESS')
  const logs = await request('/runs/' + started.id + '/logs')
  const run = await request('/runs/' + started.id)
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  page.setDefaultTimeout(20000)
  page.setDefaultNavigationTimeout(60000)
  page.on('pageerror', (error) => errors.push(error.message))
  const button = (name) => page.getByRole('button', { name, exact: true })
  const tab = (name) => page.getByRole('tab', { name, exact: true })
  const shot = (name) => page.screenshot({ path: out + '/dock-' + name + '.png' })
  const dock = page.getByRole('complementary', { name: '运行情况' })
  const grip = page.getByRole('separator', { name: '调整运行面板高度' })
  const geometry = async () => {
    const canvas = await page.locator('.graph-body').boundingBox()
    const panel = await dock.boundingBox()
    assert.ok(Math.abs(canvas.y + canvas.height - panel.y) <= 1, JSON.stringify({ canvas, panel }))
    assert.ok(canvas.height > 100)
    assert.ok(Math.abs(canvas.width - panel.width) < 1)
    return panel.height
  }
  try {
    await page.goto(origin + '/executions/' + started.id)
    await expect(dock).toBeVisible()
    await expect(tab('执行 I/O')).toBeVisible()
    await expect(dock.getByLabel('输入数据')).toContainText('alpha')
    await shot('overview')
    const before = await geometry()
    const rect = await grip.boundingBox()
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
    await page.mouse.down()
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2 - 80, { steps: 5 })
    await page.mouse.up()
    await expect.poll(geometry).toBe(before + 80)
    await grip.press('ArrowDown')
    await expect.poll(geometry).toBe(before + 60)
    const upper = page.locator('.react-flow__node[data-id="template"]')
    const upperY = async () => (await upper.boundingBox()).y
    const beforeCollapse = await upperY()
    await button('收起运行面板').click()
    await expect(tab('执行 I/O')).toHaveCount(0)
    assert.ok((await geometry()) < 80)
    // Reopen as soon as the first viewport adjustment starts. The next
    // calculation must not inherit a half-finished translation.
    await expect.poll(upperY, { intervals: [16] }).toBeGreaterThan(beforeCollapse + 10)
    await button('展开运行面板').click()
    await expect.poll(geometry).toBe(before + 60)
    await expect
      .poll(() =>
        page.locator('.graph-stage').evaluate((stage) => {
          const bounds = stage.getBoundingClientRect()
          return [...stage.querySelectorAll('.react-flow__node')].every((node) => {
            const box = node.getBoundingClientRect()
            return box.top >= bounds.top && box.bottom <= bounds.bottom
          })
        }),
      )
      .toBe(true)
    const clickNode = async (id) => page.locator('.react-flow__node[data-id="' + id + '"]').click()
    await clickNode('template')
    await expect(tab('节点 I/O')).toBeVisible()
    await expect(dock.getByLabel('输出数据')).toContainText('gamma')
    await expect(dock).not.toContainText('Array input')
    await page.getByLabel('选择节点运行').click()
    await page
      .getByRole('option')
      .filter({ hasText: /Current item · 迭代 0/ })
      .click()
    await expect(dock.getByLabel('输出数据')).toContainText('alpha')
    await shot('node')
    await tab('日志').click()
    const match = run.nodes.find((node) => node.nodeId === 'template' && node.iteration === 0)
    const filtered = logs.filter((entry) => entry.nodeRunId === match.id)
    assert.ok(filtered.length)
    await expect(dock.locator('.execution-log')).toHaveCount(filtered.length)
    for (const entry of filtered) await expect(dock).toContainText('#' + entry.id)
    await expect(dock).not.toContainText('Run SUCCESS')
    await expect(dock).not.toContainText('Node manual succeeded')
    await shot('logs')
    await dock.getByLabel('搜索日志').fill('no-match')
    await expect(dock.locator('.execution-log')).toHaveCount(0)
    await dock.getByLabel('搜索日志').fill('')
    await button('查看全部节点').click()
    await expect(dock.locator('.execution-log')).toHaveCount(logs.length)
    await expect(dock).toContainText('Run SUCCESS')
    await tab('执行 I/O').click()
    await page.getByLabel('选择节点运行').click()
    await page
      .getByRole('option')
      .filter({ hasText: /Array input · 迭代/ })
      .click()
    await expect(tab('节点 I/O')).toBeVisible()
    await page.locator('.react-flow__pane').click({ position: { x: 14, y: 16 } })
    await expect(tab('执行 I/O')).toBeVisible()
    await page.setViewportSize({ width: 390, height: 780 })
    await expect.poll(() => dock.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await geometry()
    await page.getByLabel('选择节点运行').click()
    await page
      .getByRole('option')
      .filter({ hasText: /Current item · 迭代 1/ })
      .click()
    await expect(dock.getByLabel('输出数据')).toContainText('beta')
    await expect.poll(() => dock.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await shot('mobile')
    await expect(button('查看全部节点')).toBeInViewport()
    await expect(button('收起运行面板')).toBeInViewport()
    // The same execution can be inspected in the editable designer without opening properties.
    await page.setViewportSize({ width: 1440, height: 900 })
    const designer = origin + '/designer/' + workflow.id
    await page.goto(designer + '?run=' + run.id)
    await expect(button('打开执行详情')).toBeVisible()
    await expect(tab('执行 I/O')).toBeVisible()
    const preferred = await geometry()
    assert.equal(preferred, before + 60)
    await clickNode('template')
    await expect(dock.getByLabel('输出数据')).toContainText('gamma')
    await expect(page.locator('.graph-properties')).toHaveCount(0)
    await tab('日志').click()
    await expect(dock).toContainText('Node template succeeded')
    await expect(dock).not.toContainText('Run SUCCESS')
    await expect(dock).not.toContainText('Node manual succeeded')
    await clickNode('manual')
    await expect(dock).toContainText('Node manual succeeded')
    await expect(dock).not.toContainText('Node template succeeded')
    await expect(page.locator('.graph-properties')).toHaveCount(0)
    await shot('designer-filtered')
    // Keybinds on the dock must never edit the graph.
    await grip.press('Delete')
    await expect(page.locator('.react-flow__node')).toHaveCount(definition.nodes.length)
    const handle = await grip.boundingBox()
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
    await page.mouse.down()
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2 + 60, { steps: 4 })
    await page.mouse.up()
    await expect.poll(geometry).toBe(preferred - 60)
    await button('收起运行面板').click()
    assert.ok((await geometry()) < 80)
    await button('展开运行面板').click()
    await expect.poll(geometry).toBe(preferred - 60)
    await expect(dock).not.toContainText('Run SUCCESS')
    await page.locator('.react-flow__pane').click({ position: { x: 16, y: 108 } })
    await expect(dock).toContainText('Run SUCCESS')
    await tab('执行 I/O').click()
    await page.locator('.react-flow__node[data-id="template"]').dblclick()
    await expect(page.getByRole('heading', { name: '节点配置', exact: true })).toBeVisible()
    await expect(dock.getByLabel('输出数据')).toContainText('gamma')
    await expect(page.getByRole('dialog', { name: '快速添加节点' })).toHaveCount(0)
    await expect(page.locator('.react-flow__node[data-id="template"]')).toBeInViewport({ ratio: 0.99 })
    await shot('designer-edit')
    await button('关闭面板').click()
    await button('关闭运行面板').click()
    await expect(dock).toHaveCount(0)
    await expect(page).toHaveURL(designer)
    await expect(page.locator('.react-flow__node')).toHaveCount(definition.nodes.length)

    // Exercise local input errors, concurrent submissions and cancellation of the dialog.
    await button('运行').click()
    const dialog = page.getByRole('dialog')
    const launch = button('开始运行')
    const input = dialog.getByLabel('输入 JSON', { exact: true })
    await input.fill('{')
    await launch.click()
    await expect(dialog.getByRole('alert')).toContainText('输入必须是有效的 JSON')
    await expect(launch).toBeEnabled()
    await button('关闭对话框').click()
    await expect(dialog).toHaveCount(0)
    await button('运行').click()
    await expect(input).toHaveValue(JSON.stringify(definition.exampleInput, null, 2))
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    // Hold the request briefly, but run it against the real service.
    const pending = Promise.withResolvers()
    let submitted = 0
    await page.route('**/api/workflows/' + workflow.id + '/run', async (route) => {
      submitted++
      await pending.promise
      await route.continue()
    })
    try {
      await expect(launch).toBeEnabled()
      await launch.evaluate((el) => {
        el.click()
        el.click()
      })
      await expect.poll(() => submitted).toBe(1)
      await expect(launch).toBeDisabled()
      await expect(input).toBeDisabled()
      await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeDisabled()
      await page.keyboard.press('Escape')
      await expect(dialog).toBeVisible()
    } finally {
      pending.resolve()
    }
    await page.waitForURL((url) => !!url.searchParams.get('run') && url.searchParams.get('run') !== run.id)
    await expect(dialog).toHaveCount(0)
    await expect(tab('执行 I/O')).toBeVisible()
    await expect(dock).toContainText('gamma')
    assert.equal(submitted, 1)
    const nextId = new URL(page.url()).searchParams.get('run')
    await button('打开执行详情').click()
    await expect(page).toHaveURL(origin + '/executions/' + nextId)
    await expect(dock).toBeVisible()
    // Closing the panel does not cancel an active run. Only the explicit control does.
    const waitingFlow = await request('/workflows', {
      definition: {
        name: '暂停并取消',
        nodes: [
          { id: 'start', type: 'manual-trigger', name: '入口', position: { x: 0, y: 80 }, config: {} },
          { id: 'hold', type: 'wait', name: '等待信号', position: { x: 260, y: 80 }, config: { key: 'release' } },
          { id: 'end', type: 'end', name: '结束', position: { x: 520, y: 80 }, config: {} },
        ],
        edges: [
          { id: 'a', source: 'start', target: 'hold' },
          { id: 'b', source: 'hold', target: 'end' },
        ],
      },
    })
    const waiting = await request('/workflows/' + waitingFlow.id + '/run', {
      expectedVersion: waitingFlow.version,
      input: {},
    })
    const waitingPage = origin + '/designer/' + waitingFlow.id + '?run=' + waiting.id
    await page.goto(waitingPage)
    await expect(dock.getByLabel('信号值 JSON')).toBeVisible()
    await clickNode('start')
    await expect(dock.getByLabel('信号值 JSON')).toHaveCount(0)
    await button('关闭运行面板').click()
    await expect(dock).toHaveCount(0)
    assert.equal((await request('/runs/' + waiting.id)).state, 'WAITING')
    await page.goto(waitingPage)
    await button('取消执行').click()
    await expect.poll(async () => (await request('/runs/' + waiting.id)).state).toBe('CANCELLED')
    await expect(button('取消执行')).toHaveCount(0)
    assert.deepEqual(errors, [])
    console.log(
      'Execution footer geometry, pointer and keyboard resize, collapse, selection, iteration, log isolation, full reset, mobile, designer, cancellation, dialog and single submission passed.',
    )
  } catch (cause) {
    await shot('failure')
    console.error(await page.locator('body').innerText(), errors)
    throw cause
  } finally {
    await browser.close()
  }
})
