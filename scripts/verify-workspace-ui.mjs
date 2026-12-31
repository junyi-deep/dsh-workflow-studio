import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { chromium, expect } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'
import { chooseOption } from './choose-option.mjs'

const spaces = [
  {
    id: 'shipping',
    title: '仓配自动化',
    path: '/workspace/shipping',
    sessions: [{ id: 'manual-review', title: '出库复核' }],
  },
  {
    id: 'finance',
    title: '财务核对',
    path: '/workspace/finance',
    sessions: [{ id: 'manual-report', title: '日终报表', engine: 'Claude Code' }],
  },
]
const dsh = {
  available: true,
  listModels: () => [],
  listAgents: () => ({ parents: [], presets: [] }),
  listSkills: () => [],
  workspaces: { available: () => true, list: async () => spaces, has: (id) => spaces.some((w) => w.id === id) },
}
await verifyUi(
  async ({ origin, service }) => {
    const definition = JSON.parse(
      await readFile(new URL('../examples/02-filter-map.json', import.meta.url), 'utf8'),
    )
    definition.name = '出库优先级汇总'
    const saved = await service.services.workflows.create(definition)
    const browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1450, height: 936 } })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(8000)
    const choice = (name) => page.getByRole('combobox', { name, exact: true })
    const button = (name) => page.getByRole('button', { name, exact: true })
    const screenshot = async (name) => {
      if (!process.env.DSH_TEST_PREVIEWS) return
      await page.mouse.move(1, 1)
      await page.waitForTimeout(300)
      await page.screenshot({ path: '.verification/workspace-' + name + '.png' })
    }
    try {
      await page.goto(origin + '/settings')
      const defaults = choice('默认工作区')
      await chooseOption(defaults, 'shipping')
      await expect(defaults).toHaveAttribute('data-value', 'shipping')
      await page.reload()
      await expect(defaults).toHaveAttribute('data-value', 'shipping')
      await screenshot('settings')
      await page.goto(origin + '/designer/' + saved.id)
      await button('配置面板').click()
      const space = choice('工作流工作区')
      const session = choice('绑定会话')
      await expect(space).toContainText('仓配自动化')
      await expect(session).toContainText('自动创建')
      await chooseOption(session, 'manual-review')
      await expect(space).toHaveAttribute('data-value', 'shipping')
      await chooseOption(space, 'finance')
      await expect(session).toHaveAttribute('data-value', '')
      await session.focus()
      await expect(page.getByRole('tooltip')).toContainText('复用同名')
      await session.press('Enter')
      await expect(page.getByRole('option').filter({ hasText: '日终报表' })).toBeVisible()
      await expect(page.getByRole('option').filter({ hasText: '出库复核' })).toHaveCount(0)
      await screenshot('binding')
      await page.getByRole('option').filter({ hasText: '日终报表' }).click()
      await expect
        .poll(async () => (await service.services.workflows.get(saved.id)).definition.settings, { timeout: 10000 })
        .toMatchObject({ workspaceId: 'finance', sessionId: 'manual-report' })
      await page.reload()
      await button('配置面板').click()
      await expect(session).toContainText('日终报表')
      await expect(session).toContainText('Claude Code')
      const download = page.waitForEvent('download')
      await button('更多工作流操作').click()
      await button('导出工作流').click()
      const portable = JSON.parse(await readFile(await (await download).path(), 'utf8'))
      assert.equal(portable.settings.workspaceId, undefined)
      assert.equal(portable.settings.sessionId, undefined)
      await expect(session).toHaveAttribute('data-value', 'manual-report')
      await chooseOption(space, '')
      await expect(session).toHaveAttribute('data-value', '')
      await expect(space).toContainText('仓配自动化')
      await expect
        .poll(async () => (await service.services.workflows.get(saved.id)).definition.settings.sessionId, {
          timeout: 10000,
        })
        .toBeUndefined()
      assert.deepEqual(errors, [])
      console.log('Default workspace, inherited selection, binding, reloading, switching and reset passed.')
    } catch (e) {
      await screenshot('failure')
      throw e
    } finally {
      await browser.close()
    }
  },
  { dsh },
)
