// Run after packaging. DSH_TEST_CLI names the rc.5 executable and
// DSH_TEST_LLM_MODULE its @deepseek-ai/dsh-llm/lib/index.js module.
// Both profiles are isolated from the caller's account and database.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, expect } from '@playwright/test'

const root = fileURLToPath(new URL('../', import.meta.url))
const cli = resolve(process.env.DSH_TEST_CLI ?? resolve(root, '.verification/production/cli'))
const modulePath = resolve(
  process.env.DSH_TEST_LLM_MODULE ??
    resolve(root, '.verification/production/host/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-llm/lib/index.js'),
)
const { name, version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
const tarball = resolve(process.argv[2] ?? resolve(root, `artifacts/${name}-${version}.tgz`))
for (const file of [cli, modulePath, tarball]) await access(file)
const work = resolve(root, '.verification')
await mkdir(work, { recursive: true })
const runDir = await mkdtemp(resolve(work, 'host-integrations-'))
const profile = resolve(runDir, 'profile')
const fixture = pathToFileURL(resolve(root, 'tests/fixtures/dsh-local-provider.mjs')).href
const patch = resolve(runDir, 'local.yml')
const env = {
  PATH: process.env.PATH,
  HOME: runDir,
  DSH_HOME: profile,
  ISOLATED_PROFILE: profile,
  XDG_CONFIG_HOME: runDir,
  XDG_CACHE_HOME: runDir,
  DSH_WORKFLOW_DATABASE: resolve(runDir, 'db.sqlite'),
  DSH_TEST_LLM_MODULE_URL: pathToFileURL(modulePath).href,
}
const options = { cwd: runDir, env }

// This runs only after the disposable profile reports a single studio-fixture
// provider. The two short setup messages go to the fixture. Never send a draft.
async function verifyConversation(page) {
  await page.setViewportSize({ width: 1590, height: 1030 })
  const notice = page.getByRole('button', { name: /^(Continue|继续)$/ }).first()
  if (await notice.waitFor({ timeout: 4500 }).then(() => true, () => false)) {
    await notice.click()
    await notice.waitFor({ state: 'hidden' })
  }
  const account = page.getByText(/^(Get started|开始使用)$/).first()
  if (await account.waitFor({ timeout: 4000 }).then(() => true, () => false)) {
    await page.keyboard.press('Escape')
    await account.waitFor({ state: 'hidden' })
  }

  const editor = page.locator('[contenteditable=true][role=textbox]')
  const tab = page.getByRole('tab', { name: '工作流', exact: true })
  const frame = page.locator('iframe[name="dsh-workflow-studio:session"]')
  const studio = frame.contentFrame()
  const openCopilot = () => studio.getByRole('link', { name: 'AI Copilot', exact: true }).click()
  const fill = async (prompt) => {
    await studio.getByLabel('描述工作流需求').fill(prompt)
    await studio.getByRole('button', { name: '填入当前会话' }).click()
  }
  async function start(seed, prompt) {
    await expect(editor).toHaveText('')
    await expect(page.getByRole('button', { name: /Isolated test model/ })).toBeVisible()
    await editor.fill(seed)
    await page.getByRole('button', { name: /^(Send message|发送消息)$/ }).click()
    await tab.click()
    await openCopilot()
    await fill(prompt)
    await expect(editor).toContainText(prompt)
    await expect(editor).toBeFocused()
    return editor.innerText()
  }
  const first = await start('Studio offline demo', '整理日报，自动检查遗漏。')
  await fill('这条不能覆盖已有草稿')
  await expect(studio.getByRole('alert')).toContainText('请先处理原草稿')
  assert.equal(await editor.innerText(), first)
  await page.getByRole('tab', { name: /^(Chat|对话|聊天)$/ }).click()
  await frame.waitFor({ state: 'detached' })
  assert.equal(await editor.innerText(), first)
  await page.getByRole('button', { name: /^(New session|新建会话)$/i }).last().click()
  const second = await start('Second isolated conversation', '另一个工作流')
  const sessions = page.getByRole('treeitem', { name: /OFFLINE_MODEL_OK/ })
  await expect(sessions).toHaveCount(2)
  await sessions.last().click()
  await expect(editor).toContainText('整理日报')
  assert.equal(await editor.innerText(), first)
  await tab.click()
  const previous = await frame.elementHandle()
  await sessions.first().click()
  await expect(editor).toContainText('另一个工作流')
  assert.equal(await editor.innerText(), second)
  await previous.waitForElementState('hidden')
  await openCopilot()
  await studio.getByRole('button', { name: '粘贴提案' }).click()
  const definition = {
    name: '每日汇总',
    nodes: [{ id: 'start', name: '开始', type: 'manual-trigger', position: { x: 0, y: 0 } }],
    edges: [],
  }
  const actions = [{ tool: 'create_workflow', definition }, { tool: 'validate_workflow' }]
  await studio.getByLabel('会话提案 JSON').fill(JSON.stringify({ actions }))
  await studio.getByRole('button', { name: '校验提案' }).click()
  await expect(studio.getByRole('heading', { name: '每日汇总 · 1 个节点' })).toBeVisible()
  await studio.getByRole('button', { name: '取消提案' }).click()
  assert.equal(await editor.innerText(), second)
  console.log('Native conversation view, protected drafts, session switching and local review passed.')
}

async function verify(browser, offlineModel) {
  const reservation = createServer()
  await new Promise((done, reject) =>
    reservation.once('error', reject).listen(Number(process.env.DSH_TEST_PORT ?? 0), '127.0.0.1', done),
  )
  const { port } = reservation.address()
  await new Promise((done) => reservation.close(done))
  const child = spawn(
    cli,
    ['--profile', 'web', ...(offlineModel ? ['--patch', patch] : []), '--port', String(port), '--no-open'],
    { ...options, detached: true },
  )
  let output = ''
  const capture = (chunk) => {
    output = (output + chunk.toString()).slice(-16000)
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  const origin = 'http://127.0.0.1:' + port
  const page = await browser.newPage()
  try {
    let url
    for (let attempt = 0; attempt < 200 && !url; attempt++) {
      if (child.exitCode !== null) throw Error('DSH host exited before mounting the web profile')
      url = output.split(/\s+/).find((value) => value.startsWith(origin + '/?token='))
      await delay(100)
    }
    assert.ok(url, 'DSH did not publish a local web entry')
    await page.goto(url)
    const base = origin + '/workflow-studio/api/'
    const get = async (name) => (await page.request.get(base + name)).json()
    const post = async (name, data, status = 200) => {
      const response = await page.request.post(base + name, { data, headers: { 'x-studio-csrf': '1' } })
      const body = await response.json()
      assert.equal(response.status(), status, body.error?.message)
      return body
    }
    let directory
    for (let attempt = 0; attempt < 100; attempt++) {
      directory = await get('dsh/agents')
      if (directory.parents?.length && (!offlineModel || directory.available)) break
      await delay(100)
    }
    assert.ok(directory.parents?.length)
    const providers = await get('dsh/models')
    assert.equal(providers.length, Number(offlineModel))
    const capabilities = await get('capabilities')
    for (const key of ['models', 'copilot', 'agents', 'skills']) assert.equal(capabilities[key], offlineModel, key)
    const parentId = directory.parents[0].id
    const skills = await get('dsh/skills?parentId=' + encodeURIComponent(parentId))
    assert.ok(Array.isArray(skills))
    console.log(
      JSON.stringify({
        offlineModel,
        parents: directory.parents.length,
        presets: directory.presets.length,
        skills: skills.length,
        capabilities,
      }),
    )
    if (!offlineModel) return
    assert.equal(providers[0].provider, 'studio-fixture')
    assert.ok(skills.some((s) => s.name === 'workflow-demo-skill'))
    for (const [type, config] of [
      ['model', { provider: 'studio-fixture', model: 'studio-local', userPrompt: 'ping', prompt: 'ping' }],
      ['agent', { agent: 'standard', prompt: 'ping', parentId }],
      ['skill', { skill: 'workflow-demo-skill', parameters: { input: 'ping' }, parentId }],
    ]) {
      const result = await post('nodes/test', {
        node: { id: 'demo', name: 'test', position: { x: 0, y: 0 }, type, config, timeoutMs: 10000 },
        input: {},
        confirmRisk: true,
      })
      assert.equal(result.state, 'SUCCESS', result.error)
      const text = type === 'skill' ? result.output.output : result.output
      assert.equal(text, type === 'skill' ? 'SKILL_CONFIRMED_BY_TOOL' : 'OFFLINE_MODEL_OK')
      console.log(type, result.state, text)
    }
    const proposal = await post('copilot/generate', { prompt: 'Create a manual workflow' })
    const applied = await post('copilot/apply', { confirmToken: proposal.confirmToken })
    assert.equal(applied.workflow.definition.name, 'Local proposal')
    const explanation = await post('copilot/explain', { workflow: applied.definition })
    assert.equal(explanation.explanation, 'OFFLINE_MODEL_OK')
    console.log('Copilot generate, apply and explain passed with the isolated provider.')
    await verifyConversation(page)
  } finally {
    await page.close()
    if (child.exitCode === null && child.signalCode === null) {
      process.kill(-child.pid, 'SIGINT')
      for (let attempt = 0; attempt < 50 && child.exitCode === null && child.signalCode === null; attempt++)
        await delay(100)
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL')
    }
  }
}
try {
  await writeFile(patch, '- insert:\n    - id: workflow-local-fixture\n      name: ' + JSON.stringify(fixture) + '\n')
  const install = spawnSync(cli, ['plugin', '--profile', 'web', 'add', tarball], { ...options, timeout: 120000 })
  assert.equal(install.status, 0, 'Failed to install workflow plugin in isolated web profile')
  const browser = await chromium.launch({ headless: true })
  try {
    await verify(browser, false)
    await verify(browser, true)
  } finally {
    await browser.close()
  }
} finally {
  await rm(runDir, { recursive: true, force: true })
}
