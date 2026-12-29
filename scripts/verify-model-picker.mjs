// Requires a local dsh-agent-bridge installation. Only read its catalog.
// The workflow is disposable and no model generation is requested.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdir, readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { chromium, expect } from '@playwright/test'
import { createDshCatalogServices } from '../dsh/adapters.js'
import { createClaudeBridge } from '../dsh/claude-bridge.js'
import { verifyUi } from './ui-verification-server.mjs'

const bridgeRoot =
  process.env.DSH_BRIDGE_ROOT || join(homedir(), '.dsh/profiles/tauri/node_modules/dsh-agent-bridge')
const bridge = createClaudeBridge(undefined, { bridgeRoot })
const status = await bridge.status()
assert.ok(status.available, status.reason)
const dsh = { available: true, ...createDshCatalogServices({}, { bridge }) }
const choiceKey = JSON.stringify(['claude-code', 'dsh-agent-bridge'])
await mkdir('.verification/visual-polish', { recursive: true })

await verifyUi(
  async ({ origin, service }) => {
    const definition = JSON.parse(
      await readFile(new URL('../examples/02-filter-map.json', import.meta.url), 'utf8'),
    )
    definition.name = '出库订单智能汇总'
    definition.nodes.forEach((node, index) => {
      node.name = ['开始', '筛选加急订单', '生成出库报告', '结束'][index]
    })
    const model = definition.nodes[2]
    model.type = 'model'
    model.config = { userPrompt: '请汇总加急订单的出库信息。' }
    const saved = await service.services.workflows.create(definition)
    const browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.setDefaultTimeout(8000)
    const picker = page.getByRole('combobox', { name: '模型', exact: true })
    const card = page.locator('.react-flow__node[data-id="map"]')
    const provider = page.getByRole('textbox', { name: '提供方', exact: true })
    const select = async () => {
      await picker.click()
      const local = page.getByRole('option', { name: /Claude Code.*dsh-agent-bridge/ })
      await expect(local.locator('svg[data-agent="claude"]')).toBeVisible()
      await local.click()
      await expect(picker).toHaveAttribute('data-value', choiceKey)
      await expect(provider).toHaveValue('dsh-agent-bridge')
      await expect(card.locator('svg[data-agent="claude"]')).toBeVisible()
    }
    const shot = (file) =>
      page.screenshot({ path: '.verification/visual-polish/' + file + '.png', animations: 'disabled' })
    try {
      await page.goto(origin + '/designer/' + saved.id)
      await card.click()
      await expect(picker).toHaveText('未选择')
      await page.getByRole('searchbox', { name: '搜索模型' }).fill('claude')
      await select()
      await page.mouse.move(0, 0)
      await page.waitForTimeout(260)
      await shot('model')
      await page.getByRole('button', { name: '手动保存' }).click()
      await expect(page.locator('.graph-save-state')).toHaveText('已保存 · v2')
      await page.reload()
      await card.click()
      await expect(picker).toHaveAttribute('data-value', choiceKey)
      await expect(provider).toHaveValue('dsh-agent-bridge')
      // Provider changes must never silently redirect to a same-ID model.
      await provider.fill('other-provider')
      await expect(picker).toContainText('other-provider')
      await picker.click()
      await expect(page.getByRole('option', { name: /Claude Code.*dsh-agent-bridge/ })).toHaveAttribute(
        'aria-selected',
        'false',
      )
      await page.keyboard.press('Escape')
      await expect(provider).toHaveValue('other-provider')
      await provider.clear()
      await expect(picker).toHaveText('claude-code')
      await select()
      await picker.click()
      await page.getByRole('option', { name: '未选择', exact: true }).click()
      await expect(picker).toHaveText('未选择')
      await expect(provider).toHaveValue('')
      assert.deepEqual(errors, [])
      console.log(
        'Local Claude Code picker passed · explicit selection, save, reload, provider collision and clear',
      )
    } catch (error) {
      await shot('model-error')
      throw error
    } finally {
      await browser.close()
    }
  },
  { dsh },
)
