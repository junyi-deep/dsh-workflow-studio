import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

const out = '.verification/branch'
await mkdir(out, { recursive: true })
await verifyUi(async ({ origin }) => {
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1550, height: 980 }, reducedMotion: 'reduce' })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(9000)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const node = (id) => page.locator('.react-flow__node[data-id="' + id + '"]')
  const link = (id) => page.locator('.react-flow__edge[data-id="' + id + '"]')
  const combo = (name) => page.getByRole('combobox', { name, exact: true })
  const shot = async (name) => {
    await page.mouse.move(5, 5)
    await page.waitForTimeout(280)
    await page.screenshot({ path: out + '/' + name + '.png' })
  }
  const count = async (n, e) => {
    await expect(page.locator('.react-flow__node')).toHaveCount(n)
    await expect(page.locator('.react-flow__edge')).toHaveCount(e)
  }
  const read = async () => {
    const download = page.waitForEvent('download')
    await button('更多工作流操作').click()
    await button('导出工作流').click()
    return JSON.parse(await readFile(await (await download).path(), 'utf8'))
  }
  const importGraph = async (name, nodes, edges) => {
    const def = {
      name,
      nodes: nodes.map(([id, name, type, x, y, config = {}, onError]) => ({
        id,
        type,
        name,
        position: { x, y },
        config,
        onError,
      })),
      edges: edges.map(([source, target, sourceHandle], i) => ({ id: 'e' + i, source, target, sourceHandle })),
    }
    await button('更多工作流操作').click()
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button('导入工作流').click()])
    await chooser.setFiles({
      name: 'test.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(def)),
    })
    await expect(page.getByLabel('工作流名称', { exact: true })).toHaveValue(name)
    await count(nodes.length, edges.length)
    await button('适应画布').click()
    await page.waitForTimeout(520)
  }
  const saveNewGraph = async (name) => {
    // The outgoing editor can already say "已保存" while the saved route is still loading.
    const [response] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === 'GET' && /\/api\/workflows\/[0-9a-f-]{36}$/.test(new URL(res.url()).pathname),
      ),
      button('手动保存').click(),
    ])
    assert.equal(response.status(), 200)
    const record = await response.json()
    assert.equal(record.definition.name, name)
    await page.waitForURL((url) => url.pathname === '/designer/' + record.id)
    await expect(page.locator('.graph-save-state')).toHaveText('已保存')
    await expect(page.getByLabel('工作流名称', { exact: true })).toHaveValue(name)
  }
  const drag = async (from, to, side = 0.5) => {
    const a = await from.boundingBox()
    const b = await to.boundingBox()
    await page.mouse.move(a.x + a.width * side, a.y + a.height / 2)
    await page.mouse.down()
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 18 })
    await page.mouse.up()
  }
  const toast = (text) =>
    expect(page.locator('[data-sonner-toast]').filter({ hasText: text }).last()).toBeVisible()
  const start = ['start', '开始', 'manual-trigger', 0, 100]
  const pass = { template: '{{input}}' }
  const inspect = ['inspect', '复核', 'template', 270, 100, pass]
  const bill = ['bill', '计费', 'template', 550, 0, pass]
  const notice = ['notice', '通知', 'template', 550, 210, pass]
  const end = ['end', '结束', 'end', 820, 100]
  try {
    await page.goto(origin + '/designer/new')
    await importGraph(
      '旧版多下游',
      [start, inspect, bill, notice, end],
      [
        ['start', 'inspect'],
        ['inspect', 'bill'],
        ['inspect', 'notice'],
        ['notice', 'end'],
        ['bill', 'end'],
      ],
    )
    const warning = page.getByRole('group', { name: '画布检查' })
    await expect(warning).toContainText('普通节点只能连接一个下游')
    await page.keyboard.press('Control+a')
    await page.keyboard.press('Control+c')
    await page.keyboard.press('Control+v')
    await toast('无法粘贴')
    await count(5, 5)
    await button('手动保存').click()
    await expect(node('inspect')).toHaveClass(/selected/)
    await button('运行').click()
    await expect(button('开始运行')).toHaveCount(0)
    await expect(button('添加连线')).toHaveCount(0)
    await button('编辑连线 · 默认 → 通知').scrollIntoViewIfNeeded()
    await shot('legacy')
    await button('编辑连线 · 默认 → 通知').click()
    await expect(link('e2')).toHaveClass(/selected/)
    await button('删除连线').click()
    await count(5, 4)
    await expect(warning).toHaveCount(0)
    await button('适应画布').click()
    await page.waitForTimeout(500)
    await drag(node('inspect').locator('.source'), node('notice').locator('.target'))
    await toast('普通节点只能连接一个下游')
    await count(5, 4)
    await drag(link('e4').locator('.react-flow__edgeupdater-source'), node('start').locator('.source'), 0.84)
    await toast('普通节点只能连接一个下游')
    assert.equal((await read()).edges.find((e) => e.id === 'e4').source, 'bill')
    // Replacing the target on an occupied source releases that edge's own slot.
    await drag(link('e4').locator('.react-flow__edgeupdater-target'), node('notice').locator('.target'), 0.16)
    assert.equal((await read()).edges.find((e) => e.id === 'e4').target, 'notice')
    await count(5, 4)
    await saveNewGraph('旧版多下游')
    console.log(
      'Preserved malformed import, blocked duplicate and fan-out, repaired one connection, reconnected and saved.',
    )
    for (const [name, type, config, mode, first, second] of [
      [
        '自定义分支',
        'switch',
        { value: 'input.kind', cases: [{ value: 'urgent', branch: '加急' }] },
        'fail',
        'default',
        '加急',
      ],
      ['错误出口', 'template', pass, 'error-branch', 'default', 'error'],
      ['显式并行', 'parallel', {}, 'fail', 'default', 'default'],
      ['条件分支', 'if', { condition: 'input.ok' }, 'fail', 'true', 'false'],
    ]) {
      await importGraph(
        name,
        [start, ['decide', name, type, 270, 100, config, mode], bill, notice, end],
        [
          ['start', 'decide'],
          ['decide', 'bill', first],
          ['bill', 'end'],
          ['notice', 'end'],
        ],
      )
      await node('decide').click()
      await button('添加连线').click()
      await expect(combo('输出端口')).toHaveAttribute('data-value', second)
      await combo('目标输入').click()
      await page.getByRole('option', { name: '通知', exact: true }).click()
      await button('连接节点').click()
      await count(5, 5)
      await expect(warning).toHaveCount(0)
      assert.equal((await read()).edges.find((e) => e.target === 'notice').sourceHandle, second)
      if (type !== 'parallel') await expect(button('添加连线')).toHaveCount(0)
      await saveNewGraph(name)
      if (type === 'switch') await shot('custom-switch')
      console.log(name, 'passed')
    }
    assert.deepEqual(errors, [])
  } catch (error) {
    console.log(errors)
    await shot('failure')
    throw error
  } finally {
    await browser.close()
  }
})
