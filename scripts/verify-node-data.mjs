import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'
import { verifyUi } from './ui-verification-server.mjs'
import { chooseOption } from './choose-option.mjs'
const dir = '.verification/fields'
await mkdir(dir, { recursive: true })
await verifyUi(async ({ origin, service }) => {
  const nodes = [
    ['start', '开始', 'manual-trigger', {}],
    ['order', '提取订单', 'template', { template: '{{input}}' }],
    ['check', '核对数量', 'template', { template: '{{input.units}}' }],
    ['receipt', '生成回执', 'template', { template: '仓库 ' }],
    ['end', '结束', 'end', {}],
  ]
  const def = workflowDefinitionSchema.parse({
    name: '上海仓 · 出库单核对',
    exampleInput: { customer: { name: '吴先生' }, quantity: 7 },
    nodes: nodes.map(([id, name, type, config], i) => ({
      id,
      name,
      type,
      config,
      position: { x: 270 * i, y: 50 },
    })),
    edges: nodes.slice(1).map(([id], i) => ({ id: 'edge' + i, source: nodes[i][0], target: id })),
    settings: { variables: [{ name: 'units', type: 'number', value: '0' }] },
  })
  const saved = await service.services.workflows.create(def)
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1480, height: 940 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(8000)
  const button = (name, parent = page) => parent.getByRole('button', { name, exact: true })
  const field = (name) => page.getByLabel(name, { exact: true })
  const combo = (name, value) => chooseOption(page.getByRole('combobox', { name, exact: true }), value)
  const clickNode = (id) => page.locator('.react-flow__node[data-id="' + id + '"]').click()
  const shot = async (name) => {
    await page.mouse.move(1, 1)
    await page.waitForTimeout(330)
    await page.screenshot({ path: dir + '/' + name + '.png', animations: 'disabled' })
  }
  try {
    await page.goto(origin + '/designer/' + saved.id)
    await button('环境变量').focus()
    await expect(page.getByRole('tooltip')).toContainText('变量')
    await button('环境变量').click()
    await button('添加环境变量').click()
    await combo('环境变量 2 类型', 'string')
    await field('环境变量 2 名称').fill('warehouse')
    await field('环境变量 2 默认值').fill('上海')
    await field('环境变量 2 非空').check()
    await shot('environment')
    await button('应用变量').click()
    await clickNode('order')
    await button('输入输出').click()
    await button('添加输入字段').click()
    await field('输入 1 名称').fill('customer')
    await combo('输入 1 类型', 'object')
    await button('输入 1 添加子字段').click()
    await field('输入 1.1 名称').fill('name')
    await button('输入 1.1 取值 · 引用变量').click()
    await page.getByText('input.customer.name', { exact: true }).click()
    await expect(field('输入 1.1 取值')).toHaveValue('{{input.customer.name}}')
    await field('输入 1.1 非空').check()
    await button('添加输入字段').click()
    await field('输入 2 名称').fill('count')
    await combo('输入 2 类型', 'number')
    await field('输入 2 取值').fill('{{input.quantity}}')
    await button('添加输出字段').click()
    await field('输出 1 名称').fill('units')
    await combo('输出 1 类型', 'number')
    await field('输出 1 取值').fill('{{output.count}}')
    await combo('输出 1 写入环境变量', 'units')
    await button('添加输出字段').click()
    await field('输出 2 名称').fill('client')
    await combo('输出 2 类型', 'record')
    await field('输出 2 取值').fill('{{output.customer}}')
    await shot('bindings')
    await button('关闭面板').click()
    await clickNode('receipt')
    const input = field('输出模板')
    await input.fill('仓库 ')
    const pick = button('输出模板 · 引用变量')
    await pick.click()
    const list = page.locator('.flow-ref-list')
    await expect(list).toContainText('nodes.order.client')
    await expect(list).not.toContainText('nodes.end')
    await expect(list).not.toContainText('nodes.receipt')
    await shot('picker')
    await list.getByText('env.warehouse', { exact: true }).click()
    await expect(input).toHaveValue('仓库 {{env.warehouse}}')
    await input.fill('仓库 {{env.warehouse}}，共 {{env.units}} 件，客户 ')
    await pick.click()
    await button('指定 nodes.order.client 子路径').click()
    await field('子字段路径').fill('name')
    await button('插入').click()
    await expect(input).toHaveValue(
      '仓库 {{env.warehouse}}，共 {{env.units}} 件，客户 {{nodes.order.client.name}}',
    )
    await button('运行').click()
    const go = button('开始运行')
    await expect(go).toBeEnabled()
    await field('运行变量 warehouse').fill('')
    await go.click()
    await expect(page.getByRole('alert').last()).toContainText('不能为空')
    await field('运行变量 warehouse').fill('广州')
    await shot('launch')
    await go.click()
    await page.waitForURL((url) => url.pathname.includes('/designer/') && url.searchParams.has('run'))
    const runId = new URL(page.url()).searchParams.get('run')
    await expect.poll(async () => (await service.services.runs.get(runId)).state).toBe('SUCCESS')
    const result = await service.services.runs.get(runId)
    assert.equal(result.output, '仓库 广州，共 7 件，客户 吴先生')
    assert.equal((await service.services.workflows.get(saved.id)).definition.settings.variables[1].value, '上海')
    await page.getByLabel('选择节点运行').click()
    await page.getByRole('option').filter({ hasText: '提取订单' }).click()
    await expect(field('输入数据')).toContainText('count')
    await expect(field('输入数据')).not.toContainText('quantity')
    await expect(field('输出数据')).toContainText('units')
    await page.getByText('映射前的输入', { exact: true }).click()
    await expect(field('连线传入数据')).toContainText('quantity')
    await shot('executed')
    await page.setViewportSize({ width: 375, height: 760 })
    await page.goto(origin + '/designer/' + saved.id)
    await button('环境变量').click()
    await expect(field('环境变量 2 默认值')).toHaveValue('上海')
    assert(await page.locator('.flow-env-dialog').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    await combo('环境变量 2 类型', 'string')
    const panel = page.locator('.flow-env-content')
    assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), '变量面板不应横向滚动')
    await shot('environment-narrow')
    assert.deepEqual(errors, [])
    console.log('Node field UI passed', result.output)
  } catch (e) {
    await shot('failure')
    console.log(errors)
    throw e
  } finally {
    await browser.close()
  }
})
