import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

const out = '.verification/canvas-next'
await mkdir(out, { recursive: true })
await verifyUi(
  async ({ origin }) => {
    const browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1536, height: 1000 } })
    const errors = []
    page.setDefaultTimeout(6500)
    page.on('pageerror', (e) => errors.push(e.message))
    const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
    const post = async (path, data) => {
      const response = await page.request.post(origin + '/api/' + path, {
        data,
        headers: { 'x-studio-csrf': '1' },
      })
      assert.ok(response.ok(), await response.text())
      return response.json()
    }
    const node = (id) => page.locator('.react-flow__node[data-id="' + id + '"]')
    const edge = (id) => page.locator('.react-flow__edge[data-id="' + id + '"]')
    const selected = page.locator('.react-flow__node.selected')
    const count = async (n, e) => {
      await expect(page.locator('.react-flow__node')).toHaveCount(n)
      await expect(page.locator('.react-flow__edge')).toHaveCount(e)
    }
    const shot = async (name) => {
      await page.mouse.move(0, 0)
      await page.waitForTimeout(400)
      await page.screenshot({ path: out + '/' + name + '.png', animations: 'disabled' })
    }
    const read = async () => {
      const download = page.waitForEvent('download')
      await button('更多工作流操作').click()
      await button('导出工作流').click()
      return JSON.parse(await readFile(await (await download).path(), 'utf8'))
    }
    const wait = () => page.waitForTimeout(380)
    const phone = async (name) => {
      await page.setViewportSize({ width: 375, height: 844 })
      await wait()
      const toolbar = page.locator('.react-flow__panel.graph-tools')
      const box = await toolbar.boundingBox()
      assert.ok(box.height < 62 && box.x + box.width <= 375, JSON.stringify(box))
      await shot(name)
      await page.setViewportSize({ width: 1536, height: 1000 })
      await wait()
    }
    const arrange = async (value, label = '排列全部') => {
      const trigger = button('排列设置')
      await trigger.focus()
      await expect(page.getByRole('tooltip')).toContainText('每行最多节点数')
      await trigger.click()
      const popover = page.getByRole('dialog', { name: '排列设置' })
      const input = popover.getByLabel('每行最多节点数')
      await input.fill('0')
      await expect(button(label, popover)).toBeDisabled()
      await input.fill(value)
      if (label !== '排列全部') await shot('arrange-selected')
      await button(label, popover).click()
      await expect(popover).toBeHidden()
      await wait()
    }
    const key = (combo) => page.keyboard.press(combo)
    const lasso = async (a, b) => {
      const one = await node(a).boundingBox(),
        two = await node(b).boundingBox()
      const x = one.x - 12,
        y = one.y - 10
      await page.keyboard.down('Shift')
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(two.x + two.width + 8, two.y + two.height + 8, { steps: 20 })
      await page.mouse.up()
      await page.keyboard.up('Shift')
    }
    try {
      const names = ['开始', '提取商品编码', '组合订单信息', '校验金额', '生成拣货单', '整理回执', '结束']
      const nodes = names.map((name, i) => ({
        id: i === 0 ? 'start' : i === 6 ? 'end' : 'n' + i,
        type: i === 0 ? 'manual-trigger' : i === 6 ? 'end' : 'template',
        name,
        position: { x: 100 + i * 280, y: 80 + i * 30 },
        config:
          i === 1
            ? { template: { code: 'A17' } }
            : i === 2
              ? { template: '{{nodes["n1"].code}} · {{nodes.n1.code}} · {{n1.code}}' }
              : i === 0 || i === 6
                ? {}
                : { template: '{{input}}' },
        ...(i === 2
          ? { bindings: { inputs: [{ type: 'string', name: 'code', value: '{{nodes["n1"].code}}' }] } }
          : {}),
      }))
      const edges = nodes.slice(1).map((target, i) => ({
        id: 'e' + i,
        source: nodes[i].id,
        target: target.id,
        ...(i === 1 ? { condition: 'nodes.n1.code == "n1.code"' } : {}),
      }))
      const flow = await post('workflows', { definition: { name: '批量编辑与排列', nodes, edges } })
      await page.goto(origin + '/designer/' + flow.id)
      await count(7, 6)
      await button('自动布局').click()
      await wait()
      const straight = (await read()).nodes
      assert.equal(new Set(straight.map((n) => n.position.y)).size, 1)
      await arrange('5')
      const folded = (await read()).nodes
      assert.deepEqual(
        folded.slice(0, 5).map((n) => n.position.y),
        Array(5).fill(folded[0].position.y),
      )
      assert.ok(folded[5].position.y > folded[4].position.y)
      assert.equal(folded[0].position.x, folded[5].position.x)
      await shot('folded')
      await node('n1').click({ modifiers: ['Control'] })
      await node('n2').click({ modifiers: ['Control'] })
      await expect(selected).toHaveCount(2)
      const mid = await edge('e1')
        .locator('.react-flow__edge-path')
        .evaluate((path) => {
          const point = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM())
          return { x: point.x, y: point.y }
        })
      await page.keyboard.down('Control')
      await page.mouse.click(mid.x, mid.y)
      await page.keyboard.up('Control')
      await expect(edge('e1')).toHaveClass(/selected/)
      await expect(selected).toHaveCount(2)
      await key('Control+c')
      await key('Control+v')
      await count(9, 7)
      await expect(selected).toHaveCount(2)
      const copied = await read()
      const [one, two] = copied.nodes.slice(-2)
      assert.equal(copied.edges.at(-1).source, one.id)
      assert.equal(copied.edges.at(-1).target, two.id)
      assert.equal(copied.edges.at(-1).condition, 'nodes.' + one.id + '.code == "n1.code"')
      assert.equal(two.config.template, nodes[2].config.template.replaceAll('n1', one.id))
      assert.equal(two.bindings.inputs[0].value, '{{nodes["' + one.id + '"].code}}')
      await key('Delete')
      await count(7, 6)
      await key('Control+z')
      await count(9, 7)
      await key('Control+y')
      await count(7, 6)
      await key('Escape')
      await node('n1').click({ modifiers: ['Meta'] })
      await node('n2').click({ modifiers: ['Meta'] })
      await expect(selected).toHaveCount(2)
      const field = page.getByRole('textbox', { name: '工作流名称' })
      await field.focus()
      await field.selectText()
      await key('Backspace')
      await count(7, 6)
      await field.fill('批量编辑与排列')
      await field.blur()
      await key('Escape')
      await wait()
      await lasso('n1', 'n2')
      await expect(selected).toHaveCount(2)
      await expect(page.locator('.react-flow__edge.selected')).toHaveCount(1)
      await arrange('1', '排列所选（2）')
      const partial = (await read()).nodes
      assert.equal(partial[1].position.x, partial[2].position.x)
      assert.ok(partial[2].position.y > partial[1].position.y)
      for (const i of [0, 3, 4, 5, 6]) assert.deepEqual(partial[i].position, folded[i].position)
      await key('Control+z')
      await key('Escape')
      await expect(selected).toHaveCount(0)
      await button('多选模式').click()
      await node('n1').click()
      await node('n2').click()
      await node('n3').click()
      await node('n1').click()
      await expect(selected).toHaveCount(2)
      await expect(node('n2')).toHaveClass(/selected/)
      await expect(node('n3')).toHaveClass(/selected/)
      await key('ControlOrMeta+c')
      await key('ControlOrMeta+v')
      await count(9, 7)
      await key('Delete')
      await count(7, 6)
      await key('Escape')
      await key('Control+a')
      await expect(selected).toHaveCount(7)
      await key('Delete')
      await count(2, 0)
      await expect(node('start')).toBeVisible()
      await expect(node('end')).toBeVisible()
      await key('Control+z')
      await count(7, 6)
      await key('Escape')

      await phone('workflow-phone')
      const timestamp = new Date().toISOString()
      const script = await post('browser/scripts', {
        recording: {
          version: '1.0',
          name: '录制步骤编排',
          startedAt: timestamp,
          steps: names
            .slice(1, 6)
            .map((_, i) => ({ id: 's' + i, timestamp, operation: 'wait', value: (i + 1) * 100 })),
        },
      })
      await page.goto(origin + '/recorder?scriptId=' + script.id + '&version=1')
      await count(7, 6)
      await arrange('5')
      const first = await node('start').boundingBox(),
        next = await node('step-s4').boundingBox()
      assert.ok(next.y > first.y)
      await node('step-s0').click({ modifiers: ['Control'] })
      await node('step-s1').click({ modifiers: ['Control'] })
      await expect(selected).toHaveCount(2)
      await key('Control+c')
      await key('Control+v')
      await count(9, 8)
      await expect(selected).toHaveCount(2)
      await key('Delete')
      await count(7, 6)
      await key('Control+z')
      await count(9, 8)
      await key('Control+Shift+z')
      await count(7, 6)
      await key('Escape')
      await wait()
      await lasso('step-s0', 'step-s2')
      await expect(selected).toHaveCount(3)
      await shot('recorder')
      await button('删除所选步骤').click()
      await count(4, 3)
      await key('Control+z')
      await count(7, 6)
      await key('ControlOrMeta+a')
      await expect(selected).toHaveCount(5)
      await key('Backspace')
      await count(2, 1)
      await key('Control+z')
      await count(7, 6)
      await phone('recorder-phone')
      assert.deepEqual(errors, [])
      console.log(
        'Canvas multi-selection, wrapped/partial layout, remapped clipboard, deletion and history passed.',
      )
    } catch (error) {
      await shot('failure')
      console.error(errors)
      throw error
    } finally {
      await browser.close()
    }
  },
  { browser: true },
)
