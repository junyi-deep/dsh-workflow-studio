import { chooseOption } from './choose-option.mjs'
// Browser regression checks use a fresh in-memory Runtime and an isolated Vite cache.
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { verifyUi } from './ui-verification-server.mjs'

const examples = fileURLToPath(new URL('../examples/', import.meta.url))
const files = (await readdir(examples)).filter(name => name.endsWith('.json')).sort()
const shots = process.env.DSH_WORKBENCH_SHOTS
if (shots) await mkdir(shots, { recursive: true })

await verifyUi(async ({ service, origin, target }) => {
  const errors = []
  let browser
  let page
  const shot = async name => { if (shots) await page.screenshot({ path: join(shots, name + '.png') }) }
  const request = async (path, method = 'GET', body) => {
    const response = await fetch(target + '/api' + path, {
      method, headers: { 'x-studio-csrf': '1', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const data = await response.json()
    assert.ok(response.ok, JSON.stringify(data))
    return data
  }

  try {
    browser = await chromium.launch()
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => { errors.push(error.message); console.error(error.message) })
    const editorAssets = []
    page.on('request', request => { if (/monaco/i.test(request.url())) editorAssets.push(request.url()) })
    const button = name => page.getByRole('button', { name, exact: true })
    const workflowName = page.getByLabel('工作流名称', { exact: true })
    const open = async path => { await page.goto(origin + path) }
    const importFile = async file => {
      const raw = JSON.parse(await readFile(join(examples, file), 'utf8'))
      await page.locator('input[type="file"]').setInputFiles(join(examples, file))
      await page.waitForFunction(name => document.querySelector('[aria-label="工作流名称"]')?.value === name, raw.name)
      await page.locator('.react-flow__node').first().waitFor()
      return raw
    }
    await open('/designer/new')
    await workflowName.waitFor()
    await shot('empty')
    const samples = []
    for (const file of files) {
      const raw = await importFile(file)
      await button('手动保存').click()
      await page.waitForURL(/\/designer\/[a-f0-9-]{36}$/)
      await page.locator('.graph-save-state[data-saved="true"]').waitFor({state:'attached'})
      const id = new URL(page.url()).pathname.split('/').at(-1)
      const record = await request('/workflows/' + id)
      assert.equal(record.definition.name, raw.name)
      assert.equal(record.version, 1)
      assert.deepEqual(record.definition.exampleInput, raw.exampleInput)
      samples.push(record)
    }
    console.log('Imported and reopened', samples.length, 'bundled examples.')
    const loop = samples.find(item => item.definition.nodes.some(n => n.type === 'loop'))
    await open('/designer/' + loop.id)
    await page.locator('.react-flow__node').first().waitFor()
    await page.waitForTimeout(400)
    await shot('loop')
    const stage = page.getByLabel('工作流无限画布')
    const width = (await stage.boundingBox()).width
    await button('收起节点库').click()
    assert.ok((await stage.boundingBox()).width > width)
    await button('展开节点库').click()
    const template = page.locator('.react-flow__node').filter({ hasText: 'Current item' })
    await template.click()
    await page.getByLabel('节点名称').fill('改名验证')
    await button('撤销').click()
    assert.equal(await page.getByLabel('节点名称').inputValue(), 'Current item')
    await button('JSON').click()
    const configInput = page.getByLabel('节点配置 JSON', { exact: true })
    await configInput.fill('{"x":')
    await button('运行').click()
    assert.equal(await page.getByRole('dialog').count(), 0)
    assert.deepEqual(editorAssets, [])
    await button('在高级编辑器中打开 · 节点配置 JSON').click()
    const monaco = page.locator('.monaco-editor textarea').first()
    await monaco.waitFor({ state: 'attached', timeout: 20000 })
    await button('应用到表单').click()
    await page.getByText(/JSON 格式无效/).waitFor()
    assert.ok(editorAssets.length > 0 && editorAssets.every(url => url.startsWith(origin)))
    const originalConfig = loop.definition.nodes.find(n => n.type === 'template').config
    await monaco.focus()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await page.keyboard.insertText(JSON.stringify(originalConfig))
    await button('格式化 JSON').click()
    await page.waitForTimeout(650)
    await shot('advanced')
    await button('应用到表单').click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    assert.deepEqual(JSON.parse(await configInput.inputValue()), originalConfig)
    await page.locator('.graph-save-state[data-saved="true"]').waitFor({state:'attached'})
    console.log('Checked local, lazy-loaded Monaco, validation, formatting and form synchronization.')
    await button('节点测试').click()
    await page.getByLabel('测试输入 JSON', { exact: true }).fill('{"item":"测试输入"}')
    await page.getByRole('checkbox').check()
    await button('试运行节点').click()
    await page.getByText('测试输入', { exact: true }).waitFor()
    await shot('test-node')
    await workflowName.fill('')
    await button('运行').click()
    assert.equal(await page.getByRole('dialog').count(), 0)
    assert.equal((await request('/runs')).total, 0)
    await workflowName.fill('循环校验')
    await button('运行').click()
    assert.deepEqual(JSON.parse(await page.getByLabel('输入 JSON', { exact: true }).inputValue()), loop.definition.exampleInput)
    await button('开始运行').click()
    await page.waitForURL((url) => url.pathname.includes('/designer/') && url.searchParams.has('run'))
    const runId = new URL(page.url()).searchParams.get('run')
    await button('打开执行详情').click()
    await page.waitForURL('**/executions/' + runId)
    const run = await request('/runs/' + runId)
    assert.equal(run.workflowVersion, 2)
    assert.equal(run.state, 'SUCCESS')
    const snapshot = await request('/workflows/' + loop.id)
    await request('/workflows/' + loop.id, 'PATCH', { expectedVersion: 2, definition: { ...snapshot.definition, name: '更新后的名称' } })
    await page.reload()
    await page.getByRole('heading', { name: '循环校验' }).waitFor()
    await page.getByLabel('选择节点运行').click()
    await page.getByRole('option').filter({ hasText: /Current item · 迭代 0/ }).click()
    await page.getByText('迭代 0', { exact: true }).waitFor()
    await page.waitForTimeout(400)
    await shot('history')
    await button('查看全部节点').click()
    await page.getByRole('tab', { name: '日志' }).click()
    await page.getByText('Run SUCCESS', { exact: true }).waitFor()
    for (let index = 0; index <= 505; index++) service.engine.storage.log(runId, 'info', '历史测试日志 ' + index)
    await page.reload()
    const downloading = page.waitForEvent('download')
    await button('导出 JSON').click()
    const report = JSON.parse(await readFile(await (await downloading).path(), 'utf8'))
    assert.equal(report.logs.at(-1).message, '历史测试日志 505')
    assert.equal(new Set(report.logs.map(entry => entry.id)).size, report.logs.length)
    assert.equal(report.workflow.name, '循环校验')
    console.log('Checked version binding, draft validation, execution inputs and iteration selection.')
    await open('/designer/' + loop.id)
    await workflowName.waitFor()
    await page.getByRole('link', { name: '设计器', exact: true }).click()
    await page.waitForURL('**/designer/new')
    await workflowName.fill('独立草稿')
    await page.waitForTimeout(2800)
    assert.equal((await request('/workflows/' + loop.id)).version, 3)
    await open('/designer/' + loop.id)
    await workflowName.waitFor()
    const newer = await request('/workflows/' + loop.id, 'PATCH', { expectedVersion: 3, definition: { ...snapshot.definition, name: '远端版本' } })
    await workflowName.fill('本地版本')
    await button('手动保存').click()
    await button('使用最新内容').click()
    await page.waitForFunction(name => document.querySelector('[aria-label="工作流名称"]')?.value === name, newer.definition.name)
    await page.setViewportSize({ width: 375, height: 812 })
    await page.waitForTimeout(350)
    assert.ok((await stage.boundingBox()).width >= 320)
    assert.ok(await button('检查工作流').isVisible())
    assert.equal(await button('版本历史').count(),0)
    await shot('mobile')
    await page.setViewportSize({ width: 1440, height: 900 })
    await button('切换到深色模式').click()
    await page.waitForTimeout(350)
    await shot('dark')
    await button('切换到浅色模式').click()

    const pick = label => page.getByRole('combobox', { name: label, exact: true })
    assert.equal(await page.getByRole('link', {name:'版本', exact:true}).count(),0)
    console.log('Checked historical execution snapshots, conflicts and removal of version management.')

    // An edit arriving between review and confirmation must not create a run of either version.
    await open('/designer/' + loop.id)
    await button('运行').click()
    await button('开始运行').waitFor()
    await request('/workflows/' + loop.id, 'PATCH', { expectedVersion: newer.version, definition: { ...newer.definition, name: '运行前远端保存' } })
    await button('开始运行').click()
    await button('使用最新内容').click()
    await page.waitForFunction(() => document.querySelector('[aria-label="工作流名称"]')?.value === '运行前远端保存')
    assert.equal((await request('/runs')).total, 1)

    // Hold one PATCH response while typing. The in-flight snapshot must not replace the later input.
    let unblock
    const held = new Promise(resolve => { unblock = resolve })
    let caught
    const intercepted = new Promise(resolve => { caught = resolve })
    await page.route('**/api/workflows/' + loop.id, async route => {
      const response = await route.fetch()
      caught()
      await held
      await route.fulfill({ response })
    }, { times: 1 })
    await workflowName.fill('保存中的名称')
    await button('手动保存').click()
    await intercepted
    await workflowName.fill('继续输入的名称')
    unblock()
    await page.getByText(/新的改动已保留/).waitFor()
    assert.equal(await workflowName.inputValue(), '继续输入的名称')
    assert.equal((await request('/workflows/' + loop.id)).definition.name, '保存中的名称')
    await page.reload()
    await workflowName.waitFor()
    assert.equal(await workflowName.inputValue(), '继续输入的名称')
    await page.keyboard.press('ControlOrMeta+s')
    await page.locator('.graph-save-state[data-saved="true"]').waitFor({state:'attached'})
    assert.equal((await request('/workflows/' + loop.id)).definition.name, '继续输入的名称')
    console.log('Checked stale run rejection and preservation of edits during save and reload.')
    // A failed local cleanup must not turn the next save into a duplicate or a stale write.
    await page.evaluate(() => {
      const remove = Storage.prototype.removeItem
      Storage.prototype.removeItem = function (key) {
        if (key.startsWith('dsh:designer:')) {
          Storage.prototype.removeItem = remove
          throw new DOMException('Unavailable', 'SecurityError')
        }
        return remove.call(this, key)
      }
    })
    await workflowName.fill('本机清理失败仍保留回执')
    await button('手动保存').click()
    await page.getByText('已保存，本机备份清理失败。').waitFor()
    await workflowName.fill('继续正常保存')
    await button('手动保存').click()
    await page.locator('.graph-save-state[data-saved="true"]').waitFor({state:'attached'})
    assert.equal((await request('/workflows/' + loop.id)).definition.name, '继续正常保存')

    await open('/credentials')
    await button('添加凭据').hover()
    await page.locator('#studio-tip').filter({ hasText: '加密凭据' }).waitFor()
    await button('添加凭据').click()
    await chooseOption(pick('凭据类型'), 'oauth2')
    const secret = page.getByLabel('clientSecret', { exact: true })
    assert.equal(await secret.getAttribute('type'), 'password')
    await secret.fill('discard-me')
    await button('取消').click()
    await button('添加凭据').click()
    await chooseOption(pick('凭据类型'), 'oauth2')
    assert.equal(await secret.inputValue(), '')
    await chooseOption(pick('凭据类型'), 'api-key')
    await page.getByLabel('名称', { exact: true }).fill('回归凭据')
    await page.getByLabel('apiKey').fill('test-key-only')
    await button('安全保存').click()
    await button('删除 回归凭据').waitFor()
    const credentials = await request('/credentials')
    assert.ok(!JSON.stringify(credentials).includes('test-key-only'))
    await shot('credentials')
    const http = await request('/workflows', 'POST', { definition: {
      name: '凭据引用测试',
      nodes: [
        { id: 'start', type: 'manual-trigger', name: '开始', position: { x: 0, y: 80 }, config: {} },
        { id: 'get', type: 'http', name: '请求测试', position: { x: 270, y: 80 }, config: { method: 'GET', url: 'https://example.com' } },
      ],
      edges: [{ id: 'next', source: 'start', target: 'get' }],
    } })
    await open('/designer/' + http.id)
    await page.locator('.react-flow__node').filter({ hasText: '请求测试' }).click()
    await page.getByLabel('搜索凭据', { exact: true }).fill('回归')
    await pick('凭据').click()
    await page.getByRole('option').filter({ hasText: '回归凭据' }).click()
    await button('手动保存').click()
    await page.locator('.graph-save-state[data-saved="true"]').waitFor({state:'attached'})
    assert.equal((await request('/workflows/' + http.id)).definition.nodes[1].config.credentialId, credentials[0].id)
    await open('/credentials')
    await button('删除 回归凭据').focus()
    await page.locator('#studio-tip').filter({ hasText: '检查引用' }).waitFor()
    await button('删除 回归凭据').click()
    await page.getByRole('link', { name: '凭据引用测试' }).waitFor()
    assert.equal(await button('确认删除凭据').isDisabled(), true)
    await shot('references')
    await page.keyboard.press('Escape')
    await request('/workflows/' + http.id, 'PATCH', { expectedVersion: 2, definition: http.definition })
    await button('删除 回归凭据').click()
    await button('确认删除凭据').click()
    await page.getByText('还没有凭据', { exact: true }).waitFor()
    assert.equal((await request('/credentials')).length, 0)
    console.log('Checked credential masking, reset, selector, reference-aware deletion and keyboard tips.')

    async function makeRun(type, config = {}) {
      const node = (id, type, x) => ({ id, type, name: id, position: { x, y: 80 }, config: id === 'action' ? config : {} })
      const definition = {
        name: '检查 ' + type, nodes: [node('start', 'manual-trigger', 0), node('action', type, 270), node('result', 'end', 540)],
        edges: [{ id: 'start', source: 'start', target: 'action' }, { id: 'end', source: 'action', target: 'result', ...(type === 'human-approval' ? { sourceHandle: 'approved' } : {}) }],
      }
      const flow = await request('/workflows', 'POST', { definition })
      const created = await request('/workflows/' + flow.id + '/run', 'POST', { expectedVersion: 1, input: {} })
      await open('/executions/' + created.id)
      return created.id
    }
    await makeRun('delay', { ms: 1500 })
    await page.getByRole('tab', { name: '日志' }).click()
    await page.getByText('Run SUCCESS', { exact: true }).waitFor()
    const approval = await makeRun('human-approval', { message: '批准这次操作？' })
    await page.getByLabel('审批意见').fill('测试通过')
    await shot('approval')
    await button('同意').click()
    await page.locator('.graph-document').getByText('成功', { exact: true }).first().waitFor()
    assert.equal((await request('/runs/' + approval)).state, 'SUCCESS')
    const wait = await makeRun('wait', { key: 'release' })
    await page.getByLabel('信号值 JSON').fill('{"ok":true}')
    await button('发送信号').click()
    await page.locator('.graph-document').getByText('成功', { exact: true }).first().waitFor()
    assert.equal((await request('/runs/' + wait)).state, 'SUCCESS')
    assert.deepEqual(errors, [])
    console.log('Checked navigation, conflicts, mobile, terminal logs, approval and signals.')
  } catch (cause) {
    console.error(page?.url(), await page?.locator('body').innerText().catch(() => ''))
    await shot('failure').catch(() => {})
    throw cause
  } finally {
    await browser?.close()
  }
})
