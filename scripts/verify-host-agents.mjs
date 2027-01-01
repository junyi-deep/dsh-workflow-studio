import { changeRecordingModel, createTestLibrary, verifyLibrarySelection } from './recording-host-controls.mjs'
import { prepareRecordingProfile } from './recording-host-profile.mjs'
import { verifyHostWorkspaces } from './verify-host-workspaces.mjs'
// Run after packaging. DSH_TEST_CLI names the 0.3 or 0.4 executable and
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
    resolve(
      root,
      '.verification/production/host/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-llm/lib/index.js',
    ),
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
// provider. The Studio panel makes its own requests to that provider.
async function verifyNativeDesigner(page) {
  page.setDefaultTimeout(10000)
  await page.setViewportSize({ width: 1590, height: 1030 })
  const notice = page.getByRole('button', { name: /^(Continue|继续)$/ }).first()
  if (
    await notice.waitFor({ timeout: 4500 }).then(
      () => true,
      () => false,
    )
  ) {
    await notice.click()
    await notice.waitFor({ state: 'hidden' })
  }
  const account = page.getByText(/^(Get started|开始使用)$/).first()
  if (
    await account.waitFor({ timeout: 4000 }).then(
      () => true,
      () => false,
    )
  ) {
    await page.keyboard.press('Escape')
    await account.waitFor({ state: 'hidden' })
  }

  if (process.env.DSH_TEST_KNOWLEDGE) await createTestLibrary(page)
  await expect(page.getByRole('tab', { name: '工作流', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Workflow Studio', exact: true }).click()
  const frame = page.locator('iframe[title="DSH Workflow Studio"]')
  const studio = frame.contentFrame()
  await studio.getByRole('link', { name: '设计器', exact: true }).click()
  await studio.getByRole('button', { name: 'DSH 会话', exact: true }).click()
  const input = page.locator('.workflow-native-chat [contenteditable=true]').first()
  await expect(input).toBeVisible()
  await studio.getByRole('button', { name: 'AI 编排', exact: true }).click()
  await expect(input).toContainText('工作流')
  await expect(studio.getByLabel('描述工作流需求')).toHaveCount(0)
  console.log('DSH native composer and canvas quote passed.')
  // Replace only the Electron transport. Run the packaged guest scripts in Chromium.
  const guest = await page.context().browser().newPage()
  const weekly = 'https://github.com/trending?since=weekly'
  await guest.route('**/*', (route) =>
    route.request().url() === weekly
      ? route.fulfill({
          contentType: 'text/html',
          body: '<main><h1>STUDIO_WEEKLY_TOP_TEN</h1><input value="PRIVATE_TEST_VALUE"><textarea>PRIVATE_TEST_VALUE</textarea><div hidden>PRIVATE_TEST_VALUE</div></main>',
        })
      : route.abort(),
  )
  await page.exposeFunction('loadRecordingPage', async (url) => {
    assert.equal(url, weekly)
    await guest.goto(url)
  })
  await page.exposeFunction('runRecordingScript', async (source) => {
    const result = await guest.evaluate(source)
    assert.ok(!JSON.stringify(result ?? '').includes('PRIVATE_TEST_VALUE'))
    return result
  })
  await page.bringToFront()
  await page.evaluate(() => {
    window.dshDesktop = {
      protocolVersion: 1,
      browser: {
        acquire: async () => ({ lease: 'recording', partition: 'test' }),
        release: async () => {},
        onOpenRequested: () => () => {},
      },
    }
    const create = document.createElement.bind(document)
    document.createElement = (tag, opts) => {
      const el = create(tag, opts)
      if (tag !== 'webview') return el
      let url = 'about:blank'
      el.getURL = () => url
      el.loadURL = async (target) => {
        await window.loadRecordingPage(target)
        url = target
        el.dispatchEvent(new Event('dom-ready'))
        el.dataset.url = target
      }
      el.executeJavaScript = window.runRecordingScript
      setTimeout(() => el.dispatchEvent(new Event('dom-ready')), 50)
      return el
    }
  })
  await studio.getByRole('link', { name: '浏览器录制' }).click()
  await studio.getByLabel('录制方式').click()
  await studio.getByRole('option', { name: 'DSH 内置浏览器' }).click()
  await studio.getByRole('button', { name: 'DSH 会话录制' }).click()
  await expect(page.locator('.workflow-guest small')).toContainText('支持工具', { timeout: 10000 })
  const composer = page.locator('.workflow-guest [contenteditable=true]').first()
  await composer.waitFor()
  await expect(composer).toBeFocused()
  await changeRecordingModel(page, 'Recording test model')
  if (process.env.DSH_TEST_KNOWLEDGE) await verifyLibrarySelection(page)
  await composer.fill('打开 github 的 Trending ，查看周的 Top10 仓库')
  await composer.press('Enter')
  await expect(page.locator('.workflow-guest webview')).toHaveAttribute(
    'data-url',
    'https://github.com/trending?since=weekly',
    { timeout: 15000 },
  )
  await expect(page.locator('.workflow-guest output')).toContainText('2 步')
  await expect(page.locator('.workflow-native-chat')).toContainText('RECORDER_READ_CONFIRMED')
  await composer.fill('只回复一条文字')
  await composer.press('Enter')
  await expect(page.locator('.workflow-guest small')).toContainText('本轮未操作')
  await page.locator('.workflow-guest .finish').click()
  await expect(page.locator('.workflow-guest')).toHaveCount(0)
  await guest.close()
  console.log('DSH recording tool call and page result passed.')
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
    assert.equal(providers.length, offlineModel ? 2 : 0)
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
    await verifyHostWorkspaces({ page, base, get, post, parentId })
    const proposal = await post('copilot/generate', { prompt: 'Create a manual workflow' })
    const applied = await post('copilot/apply', { confirmToken: proposal.confirmToken })
    assert.equal(applied.workflow.definition.name, 'Local proposal')
    const explanation = await post('copilot/explain', { workflow: applied.definition })
    assert.equal(explanation.explanation, 'OFFLINE_MODEL_OK')
    console.log('Copilot generate, apply and explain passed with the isolated provider.')
    await verifyNativeDesigner(page)
  } catch (error) {
    await page.screenshot({ path: resolve(work, 'host-test-failure.png') }).catch(() => {})
    throw error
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
  await writeFile(
    patch,
    '- id: workspace-controller\n  config:\n    documentsDirectory: ' +
      JSON.stringify(resolve(runDir, 'Documents')) +
      '\n- insert:\n    - id: workflow-local-fixture\n      name: ' +
      JSON.stringify(fixture) +
      '\n',
  )
  await prepareRecordingProfile(cli, options)
  const install = spawnSync(
    cli,
    [
      'plugin',
      '--profile',
      'web',
      'add',
      tarball,
      ...(process.env.DSH_TEST_KNOWLEDGE ? [resolve(process.env.DSH_TEST_KNOWLEDGE)] : []),
    ],
    { ...options, timeout: 120000 },
  )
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
