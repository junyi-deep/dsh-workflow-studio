import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { chromium, expect } from '@playwright/test'

const tempRoot = await mkdtemp(resolve(tmpdir(), 'dws-skill-ui-'))
try {
  // Load Studio and all client adapters only after redirecting their home directories.
  for (const name of ['HOME', 'DSH_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'USERPROFILE']) {
    process.env[name] = resolve(tempRoot, name)
    await mkdir(process.env[name], { mode: 0o700 })
  }
  const { verifyUi } = await import('./ui-verification-server.mjs')
  const { createManagedSkills } = await import('../dsh/managed-skills.js')
  const database = resolve(tempRoot, 'test.sqlite')
  const managedSkills = createManagedSkills({ database, root: resolve(tempRoot, 'managed') })
  await mkdir(resolve(tempRoot, 'workspace'))
  const project = await realpath(resolve(tempRoot, 'workspace'))
  const workspaces = [{ id: 'orders', title: '订单协作', path: project, sessions: [] }]
  const localDsh = {
    available: true,
    listModels: () => [],
    listAgents: () => ({ parents: [], presets: [] }),
    listSkills: () => [],
    workspaces: {
      available: () => true,
      list: async () => workspaces,
      has: (id) => workspaces.some((item) => item.id === id),
    },
  }
  const authToken = randomUUID()
  const out = '.verification/managed-ui'
  await mkdir(out, { recursive: true })

  await verifyUi(
    async ({ origin }) => {
      const browser = await chromium.launch()
      const page = await browser.newPage({
        viewport: { width: 1440, height: 960 },
        permissions: ['clipboard-read', 'clipboard-write'],
      })
      page.setDefaultTimeout(12000)
      const errors = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.addInitScript((token) => sessionStorage.setItem('studio:auth:/api', token), authToken)
      const request = async (path, data, method = 'POST') => {
        const result = await page.request.fetch(origin + '/api/' + path, {
          method,
          data,
          headers: { authorization: 'Bearer ' + authToken, 'x-studio-csrf': '1' },
        })
        assert.ok(result.ok(), await result.text())
        return result.json()
      }
      const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
      const dialog = page.getByRole('dialog', { name: '管理本机 Skill' })
      const checkbox = (name) => dialog.getByRole('checkbox', { name, exact: true })
      const open = button('安装 Skill')
      const dsh = checkbox('安装到 DSH')
      const search = dialog.getByRole('searchbox')
      const alias = dialog.getByLabel('命令别名')
      const tip = page.getByRole('tooltip')
      const scopePicker = dialog.getByRole('combobox', { name: '选择 DSH 工作区' })
      const userButton = button('当前用户', dialog)
      const projectButton = button('指定项目', dialog)
      const skillsPath = resolve(process.env.DSH_HOME, 'skills')
      const shot = async (name) => {
        await page.mouse.move(0, 0)
        await page.waitForTimeout(300)
        await page.screenshot({ path: out + '/' + name + '.png' })
      }
      const checkTip = async (locator, text) => {
        await page.mouse.move(0, 0)
        await locator.scrollIntoViewIfNeeded()
        await locator.focus()
        await expect(tip).toContainText(text)
        await expect(tip).toBeInViewport({ ratio: 1 })
      }
      const apply = async (label, action = 'install', scope = 'user', targets = ['dsh']) => {
        const [response] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.url() === origin + '/api/skills/managed' && response.request().method() === 'POST',
          ),
          button(label, dialog).click(),
        ])
        const input = response.request().postDataJSON()
        assert.equal(input.action, action)
        assert.equal(input.scope, scope)
        assert.deepEqual(input.targets, targets)
        assert.ok(response.ok(), await response.text())
        const state = await response.json()
        assert.equal(state.scope, scope)
        assert.ok(
          state.results.length === targets.length && state.results.every((result) => result.ok),
          JSON.stringify(state.results),
        )
        await expect(dialog.getByRole('status')).toContainText(state.results[0].message)
        return { input, state }
      }
      try {
        const definition = JSON.parse(
          await readFile(new URL('../examples/02-filter-map.json', import.meta.url), 'utf8'),
        )
        definition.name = '每日订单核对'
        const workflow = await request('workflows', { definition })
        const startedAt = new Date().toISOString()
        const recording = {
          version: '1.0',
          name: '订单回执',
          startedAt,
          steps: [{ id: 'shot', timestamp: startedAt, operation: 'screenshot' }],
        }
        const script = await request('browser/scripts', {
          recording: { ...recording, initialUrl: 'https://example.org/' },
        })
        await request('browser/scripts', { recording: { ...recording, name: '接续上一页' } })
        await request('browser/scripts', {
          recording: {
            ...recording,
            name: '需要凭据',
            initialUrl: 'https://example.org/',
            steps: [
              {
                id: 'login',
                timestamp: startedAt,
                operation: 'fill',
                locator: { kind: 'locator', value: '#pin' },
                value: '[REDACTED]',
                sensitive: true,
              },
            ],
          },
        })
        await page.goto(origin + '/workflows')
        await button('更多操作').click()
        const item = page.getByRole('menuitem', { name: '安装 Skill', exact: true })
        await item.hover()
        await expect(tip).toContainText('当前工作流')
        await item.click()
        const selected = checkbox('选择工作流 ' + definition.name)
        await expect(selected).toBeChecked()
        await expect(userButton).toHaveAttribute('aria-pressed', 'true')
        await expect(checkbox('选择浏览器脚本 需要凭据')).toBeDisabled()
        await expect(dialog).toContainText('敏感输入')
        await expect(checkbox('选择浏览器脚本 接续上一页')).toBeDisabled()
        await expect(button('安装 Skill', dialog)).toBeDisabled()
        await expect(checkbox('安装到 Claude Code')).toBeVisible()
        await expect(checkbox('安装到 Codex')).toBeVisible()
        await dsh.check()
        await alias.fill('invalid Name')
        await expect(button('安装 Skill', dialog)).toBeDisabled()
        await expect(dialog.getByRole('alert')).toContainText('小写')
        await alias.fill('order-check')
        await shot('workflow')
        const first = await apply('安装 Skill')
        assert.equal(first.input.items[0].alias, 'order-check')
        const command = first.state.items.find((i) => i.id === workflow.id).targets.dsh.command
        assert.ok(command.includes('dws-workflow-order-check'), command)
        assert.ok((await readdir(skillsPath)).includes('dws-workflow-order-check'))
        const copy = button('复制 每日订单核对 的 DSH 命令', dialog)
        await checkTip(copy, '复制 DSH')
        await copy.click()
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command)
        await alias.fill('user-alias')
        await projectButton.click()
        await expect(button('安装 Skill', dialog)).toHaveCount(0)
        await checkTip(scopePicker, '本机项目目录')
        await scopePicker.press('ArrowDown')
        const option = page.getByRole('option', { name: /订单协作/ })
        await expect(option).toContainText(project)
        await page.keyboard.press('Enter')
        await expect(selected).toBeChecked()
        await expect(dsh).not.toBeChecked()
        await expect(alias).toHaveValue('')
        const projectScope = await scopePicker.getAttribute('data-value')
        assert.match(projectScope, /^project:[0-9a-f]{64}$/)
        await expect(dialog).toContainText(project)
        await expect(dialog.locator('code')).toHaveCount(0)
        await dsh.check()
        await alias.fill('project-order')
        await apply('安装 Skill', 'install', projectScope)
        await expect(dialog.locator('code')).toContainText('project-order')
        await expect(copy).toBeInViewport({ ratio: 1 })
        assert.ok(
          (await readdir(resolve(project, '.dsh', 'skills'))).some((name) => name.includes('project-order')),
        )
        assert.ok(!(await readdir(skillsPath)).some((name) => name.includes('project-order')))
        await shot('project')
        await button('移除 Skill', dialog).click()
        await expect(dialog.getByRole('alert')).toContainText('project-order')
        await apply('确认移除', 'remove', projectScope)
        await expect(dialog.locator('code')).toHaveCount(0)
        await userButton.click()
        await expect(dialog.locator('code')).toHaveText(command)
        await expect(dsh).not.toBeChecked()
        await button('完成', dialog).click()
        await expect(button('更多操作')).toBeFocused()

        const child = await request('workflows', { definition: { ...definition, name: '生成每日汇总' } })
        const nodes = definition.nodes.map((node) =>
          node.id === 'filter' ? { ...node, type: 'subworkflow', config: { workflowId: child.id } } : node,
        )
        await request(
          'workflows/' + workflow.id,
          { definition: { ...definition, nodes, name: '每日订单核对更新版' }, expectedVersion: workflow.version },
          'PATCH',
        )
        await page.goto(origin + '/designer/' + workflow.id)
        await button('更多工作流操作').click()
        await expect(button('导出 Skill')).toBeVisible()
        await checkTip(open, '管理 DSH')
        await open.click()
        await expect(dialog).toContainText('待更新')
        await dsh.check()
        const update = await apply('更新 Skill')
        assert.equal(update.input.items[0].version, 2)
        assert.equal(update.state.items.find((i) => i.id === workflow.id).targets.dsh.command, command)
        await expect(dialog).not.toContainText('待更新')
        await page.keyboard.press('Escape')
        await expect(open).toBeFocused()

        await request(
          'workflows/' + child.id,
          { definition: { ...definition, name: '每日汇总修订版' }, expectedVersion: child.version },
          'PATCH',
        )
        await page.goto(origin + '/workflows')
        await page.getByRole('checkbox', { name: '选择 每日订单核对更新版' }).check()
        await button('批量安装 Skill').click()
        await expect(dialog).toContainText('依赖已变更，待更新')
        await button('浏览器脚本', dialog).click()
        await search.fill('回执')
        await checkbox('选择浏览器脚本 订单回执').check()
        await expect(dialog).toContainText('已选 2 项')
        await expect(dialog).toContainText('含筛选外 1 项')
        await expect(alias).toHaveCount(0)
        await search.clear()
        await button('全部', dialog).click()
        await dsh.check()
        const batch = await apply('安装或更新 Skill')
        assert.equal(batch.input.items.length, 2)
        await expect(dialog).not.toContainText('待更新')
        await expect(dialog.locator('code')).toHaveCount(2)
        await shot('batch')
        await button('完成', dialog).click()

        await page.setViewportSize({ width: 375, height: 780 })
        await page.goto(origin + '/recorder?scriptId=' + script.id + '&version=1')
        await expect(open).toBeEnabled()
        await expect(open).toBeInViewport()
        await open.click()
        await expect(checkbox('选择浏览器脚本 订单回执')).toBeChecked()
        await checkTip(button('复制 订单回执 的 DSH 命令', dialog), '复制 DSH')
        assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
        await shot('mobile')
        await projectButton.click()
        await scopePicker.click()
        await option.click()
        await expect(checkbox('选择浏览器脚本 订单回执')).toBeChecked()
        assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
        await expect(button('安装 Skill', dialog)).toBeInViewport()
        await shot('project-mobile')
        await expect(scopePicker).toHaveAttribute('data-value', projectScope)
        await dsh.check()
        await checkbox('安装到 Codex').check()
        await alias.fill('order-proof')
        await apply('安装 Skill', 'install', projectScope, ['dsh', 'codex'])
        await expect(dialog.locator('code')).toHaveCount(2)
        await expect(button('复制 订单回执 的 DSH 命令', dialog)).toBeInViewport({ ratio: 1 })
        await expect(button('移除 Skill', dialog)).toBeInViewport({ ratio: 1 })
        await shot('project-installed-mobile')
        await button('移除 Skill', dialog).click()
        await expect(dialog.getByRole('alert')).toContainText('2 个命令')
        await apply('确认移除', 'remove', projectScope, ['dsh', 'codex'])
        await button('完成', dialog).click()
        await expect(open).toBeFocused()
        await page.getByLabel('脚本名称').fill('尚未保存的录制')
        await expect(open).toBeDisabled()
        await checkTip(open, '请先保存脚本')
        await page.goto(origin + '/designer/new')
        await page.getByLabel('工作流名称').fill('尚未保存的流程')
        await button('更多工作流操作').click()
        await expect(open).toBeDisabled()
        await checkTip(open, '请先保存工作流')
        await expect(button('运行')).toBeInViewport()
        await shot('designer-mobile')

        await page.setViewportSize({ width: 1440, height: 960 })
        await page.goto(origin + '/settings')
        await button('管理本机 Skill').click()
        await button('已安装', dialog).click()
        await checkbox('全选当前结果').check()
        await dsh.check()
        await button('移除 Skill', dialog).click()
        await expect(dialog.getByRole('alert')).toContainText('2 个命令')
        await button('取消', dialog).click()
        await expect(dialog.locator('code')).toHaveCount(2)
        await button('移除 Skill', dialog).click()
        await apply('确认移除', 'remove')
        await expect(dialog.locator('code')).toHaveCount(0)
        assert.equal((await readdir(skillsPath)).filter((name) => name.startsWith('dws-')).length, 0)
        await button('全部', dialog).click()
        await expect(checkbox('选择工作流 每日订单核对更新版')).toBeVisible()
        await expect(checkbox('选择浏览器脚本 订单回执')).toBeVisible()
        await button('完成', dialog).click()
        workspaces.length = 0
        await button('管理本机 Skill').click()
        await projectButton.click()
        await expect(dialog).toContainText('没有带本机路径的 DSH 工作区')
        await expect(button('安装 Skill', dialog)).toHaveCount(0)
        assert.deepEqual(errors, [])
        console.log(
          'Managed Skill UI passed · DSH user and project scopes, copy, update, batch, removal, drafts, restricted steps, tips and mobile',
        )
      } catch (error) {
        console.error(page.url(), errors)
        await page.screenshot({ path: out + '/error.png' })
        throw error
      } finally {
        await browser.close()
      }
    },
    { authToken, browser: true, database, managedSkills, dsh: localDsh },
  )
} finally {
  await rm(tempRoot, { recursive: true, force: true })
}
