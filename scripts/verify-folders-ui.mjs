import { readFile, mkdir } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { chromium, expect } from '@playwright/test'
import { chooseOption } from './choose-option.mjs'
import { verifyUi } from './ui-verification-server.mjs'

await verifyUi(async ({ origin, service }) => {
  const out = '.verification/folders'
  await mkdir(out, { recursive: true })
  const flow = JSON.parse(await readFile(new URL('../examples/02-filter-map.json', import.meta.url), 'utf8'))
  const save = (name, category, definition = flow) =>
    service.services.workflows.create({ ...definition, name, category })
  const child = await save('生成仓储摘要', '共享/工具')
  const parent = {
    ...flow,
    nodes: flow.nodes.map((n) =>
      n.id === 'filter' ? { ...n, type: 'subworkflow', config: { workflowId: child.id } } : n,
    ),
  }
  const order = await save('华北订单复核', '销售/订单/华北', parent)
  await save('华南订单复核', '销售/订单/华南', parent)
  await save('每日结账', '财务/日报')
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(9500)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('response', (res) => {
    if (res.status() >= 400) errors.push(res.url() + ' ' + res.status())
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const label = (name) => page.getByLabel(name, { exact: true })
  const open = (path) => button('打开目录 ' + path)
  const option = async (path, action) => {
    await button('目录操作 ' + path).click()
    await page.getByRole('menuitem', { name: action, exact: true }).click()
  }
  const download = async (name) => {
    const request = page.waitForEvent('download')
    await button(name).click()
    const file = await request
    const data = await readFile(await file.path())
    return { name: file.suggestedFilename(), mimeType: 'application/json', buffer: data }
  }
  const shot = async (name) => {
    await page.mouse.move(0, 0)
    await page.waitForTimeout(200)
    await page.screenshot({ path: out + '/' + name + '.png' })
  }
  try {
    await page.goto(origin + '/workflows')
    await open('销售').click()
    await expect(page.locator('.pager')).toContainText('共 2 条')
    await button('收起销售').focus()
    await expect(page.getByRole('tooltip')).toContainText('收起子目录')
    await page.keyboard.press('Enter')
    await expect(open('销售/订单')).toHaveCount(0)
    await button('展开销售').click()
    await open('销售/订单').click()
    await label('选择本页所有工作流').check()
    await button('批量导出').waitFor()
    await shot('tree')
    const first = JSON.parse((await download('批量导出')).buffer.toString())
    assert.equal(first.workflows.length, 3)
    assert.equal(first.roots.length, 2)
    assert.ok(!JSON.stringify(first).includes(child.id))
    await button('清空选择').click()
    await option('销售', '新建子目录')
    await label('目录名称').fill('空目录')
    await button('创建').click()
    await open('销售/空目录').click()
    await option('销售/空目录', '重命名或移动')
    await label('目录名称').fill('售后')
    await button('保存修改').click()
    await open('销售/售后').waitFor()
    await open('销售').click()
    const file = await download('导出目录')
    assert.ok(JSON.parse(file.buffer.toString()).folders.includes('销售/售后'))
    await label('选择 华北订单复核').check()
    await button('移动到目录').click()
    await chooseOption(label('目标目录'), '财务/日报')
    await button('确认移动').click()
    await expect(open('财务/日报')).toHaveAttribute('aria-current', 'page')
    assert.equal((await service.services.workflows.get(order.id)).definition.category, '财务/日报')
    await button('全部工作流').click()
    await label('导入工作流文件').setInputFiles([file])
    await chooseOption(label('导入位置'), '财务')
    await shot('import')
    await button('确认导入').click()
    await open('财务/销售/售后').waitFor()
    await open('财务/销售/订单/华北').click()
    await expect(page.locator('.pager')).toContainText('共 1 条')
    const copy = (
      await service.services.workflows.list({
        category: '财务/销售/订单/华北',
        page: 1,
        pageSize: 10,
        sort: 'name',
        order: 'asc',
      })
    ).items[0]
    const remapped = copy.definition.nodes[1].config.workflowId
    assert.notEqual(remapped, child.id)
    assert.equal((await service.services.workflows.get(remapped)).definition.category, '财务/共享/工具')
    await button('全部工作流').click()
    await label('导入工作流文件').setInputFiles(
      ['每周核对', '每月归档'].map((name) => ({
        name: name + '.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({ ...flow, name, category: '批量/报表' })),
      })),
    )
    await button('确认导入').click()
    await open('批量/报表').click()
    await expect(page.locator('.pager')).toContainText('共 2 条')
    await page.setViewportSize({ width: 375, height: 810 })
    await expect(page.getByRole('button', { name: '分类目录', exact: true })).toBeVisible()
    await shot('narrow')
    const overflow = await page.evaluate(() =>
      [document.documentElement, ...document.querySelectorAll('.studio-page,.studio-table,.folder-panel')].some(
        (el) => el.scrollWidth > el.clientWidth + 1,
      ),
    )
    assert.equal(overflow, false)
    await page.setViewportSize({ width: 1440, height: 930 })
    await option('销售/售后', '删除空目录')
    await button('确认删除').click()
    await expect(open('销售/售后')).toHaveCount(0)
    const chooser = page.waitForEvent('filechooser')
    await option('销售/订单/华南', '导入到此目录')
    await (await chooser).setFiles([file])
    await expect(label('导入位置')).toHaveAttribute('data-value', '销售/订单/华南')
    await button('取消').click()
    await open('销售/订单/华南').click()
    await page.getByRole('link', { name: '新建工作流' }).click()
    const category = label('工作流分类')
    await button('配置面板').click()
    await expect(category).toHaveAttribute('data-value', '销售/订单/华南')
    await chooseOption(category, '财务')
    await expect(category).toHaveAttribute('data-value', '财务')
    assert.deepEqual(errors, [])
    console.log(
      'Nested folders, batch export and import, dependency remapping, empty folders, responsive UI and keyboard tips passed.',
    )
  } catch (e) {
    console.error(errors, (await page.locator('body').innerText()).slice(-460))
    await shot('failure')
    throw e
  } finally {
    await browser.close()
  }
})
