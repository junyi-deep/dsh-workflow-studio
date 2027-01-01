import { changeRecordingModel, createTestLibrary, verifyLibrarySelection } from './recording-host-controls.mjs'
import { prepareRecordingProfile } from './recording-host-profile.mjs'
// Explicitly paid end-to-end test. Never part of verify or the default CI jobs.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomInt } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron, expect } from '@playwright/test'

assert.equal(process.env.DSH_TEST_KIMI, '1', 'This test bills Kimi. Set DSH_TEST_KIMI=1 to run it.')
const which = process.argv[2] ?? 'form'
assert.ok(['form', 'github', 'github-ui', 'recovery'].includes(which))
const github = which.startsWith('github')
const chosenModel = which === 'github-ui' ? 'Kimi K3.1 Pro' : 'Kimi K3.2 Flash'
const root = fileURLToPath(new URL('../', import.meta.url))
const desktop = resolve(
  process.env.DSH_TEST_ELECTRON ??
    '/Applications/DSH Tauri.app/Contents/Resources/runtime/darwin-arm64/DSH Tauri.app/Contents/MacOS/DSH Tauri',
)
const guests = resolve(process.env.DSH_TEST_GUESTS ?? resolve(desktop, '../../../../runtime/browser.cjs'))
const cli = resolve(process.env.DSH_TEST_CLI ?? resolve(root, '.verification/04/cli'))
const { version, name } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
const archive = resolve(root, 'artifacts', name + '-' + version + '.tgz')
const knowledge = process.env.DSH_TEST_KNOWLEDGE && resolve(process.env.DSH_TEST_KNOWLEDGE)
const credentials = resolve(process.env.DSH_HOME ?? resolve(homedir(), '.dsh'), '.credentials.yaml')
for (const item of [archive, desktop, guests, cli, credentials]) await access(item)
if (knowledge) await access(knowledge)
const archiveHash = createHash('sha256')
  .update(await readFile(archive))
  .digest('hex')
const resources = process.env.DSH_TEST_TAURI_MODULES && resolve(process.env.DSH_TEST_TAURI_MODULES)
const profileName = resources ? 'tauri' : 'web'
const out = resolve(root, '.verification/session-live', resources ? 'tauri-' + which : which)
await mkdir(out, { recursive: true, mode: 0o700 })
await rm(resolve(out, 'verification.json'), { force: true })
const dir = await mkdtemp(resolve(out, 'run-'))
const profile = resolve(dir, 'profile')
const env = {
  HOME: dir,
  PATH: process.env.PATH,
  DSH_HOME: profile,
  ISOLATED_PROFILE: profile,
  XDG_CONFIG_HOME: dir,
  XDG_CACHE_HOME: dir,
  DSH_WORKFLOW_DATABASE: resolve(dir, 'studio.sqlite'),
}
const code = 'OK-' + randomInt(100000, 999999)
const patch = resolve(dir, 'live.yml')
const config = [
  { id: 'credentials', config: { path: credentials, watch: false } },
  {
    id: 'llm-pi-ai',
    config: {
      providers: {
        'kimi-coding': {
          apiKeyEnv: 'KIMI_CODING_API_KEY',
          baseURL: 'https://api.kimi.com/coding/v1',
          models: [
            { id: 'k3.2-flash', name: 'Kimi K3.2 Flash' },
            { id: 'k3.1-pro', name: 'Kimi K3.1 Pro' },
          ].map((model) => ({
            ...model,
            contextWindow: 1048576,
            maxTokens: 1048576,
            input: ['text', 'image'],
            reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
          })),
        },
      },
    },
  },
  { id: 'agent-default-model', config: { provider: 'kimi-coding', model: 'k3.2-flash', reasoningEffort: 'low' } },
  { id: 'workspace-controller', config: { documentsDirectory: resolve(dir, 'Documents') } },
]

let host, app, page
// The desktop profile is normally provisioned by the shell. Build a fresh
// copy using only bundled UI modules, never the user's live profile/config.
async function addDesktopModules(directory) {
  const file = resolve(directory, 'package.json')
  const manifest = JSON.parse(await readFile(file, 'utf8'))
  const modules = ['dsh-tauri', 'dsh-taiwind', 'dsh-tauri-ui', 'dsh-tauri-model']
  for (const id of modules) {
    const source = resolve(resources, id)
    await access(resolve(source, 'package.json'))
    await symlink(source, resolve(directory, 'node_modules', id), 'junction')
    manifest.dependencies[id] = 'file:' + source
    manifest.dsh.profile.bundles.push(id)
  }
  await writeFile(file, JSON.stringify(manifest))
}

async function launch() {
  await writeFile(patch, JSON.stringify(config), { mode: 0o600 })
  const options = { env, cwd: dir }
  const prepared = await prepareRecordingProfile(cli, options)
  const directory = resolve(profile, 'profiles', profileName)
  if (resources) {
    const template = JSON.parse(await readFile(prepared, 'utf8'))
    await mkdir(directory)
    await writeFile(resolve(directory, 'package.json'), JSON.stringify({ ...template, name: 'dsh-profile-tauri' }))
  }
  const install = spawnSync(
    cli,
    ['plugin', '--profile', profileName, 'add', archive, ...(knowledge ? [knowledge] : [])],
    { ...options, timeout: 120000 },
  )
  assert.equal(install.status, 0, 'Disposable profile install failed')
  if (resources) await addDesktopModules(directory)
  const reservation = createServer()
  await new Promise((ok, fail) => reservation.once('error', fail).listen(0, '127.0.0.1', ok))
  const { port } = reservation.address()
  await new Promise((ok) => reservation.close(ok))
  host = spawn(cli, ['--profile', profileName, '--patch', patch, '--port', String(port), '--no-open'], {
    ...options,
    detached: true,
  })
  let output = ''
  const capture = (chunk) => {
    output = (output + chunk.toString()).slice(-16000)
  }
  host.stdout.on('data', capture)
  host.stderr.on('data', capture)
  let entry
  for (let i = 0; i < 300 && !entry; i++) {
    assert.equal(host.exitCode, null, 'DSH failed to load the Kimi test profile')
    await delay(100)
    entry = output.split(/\s+/).find((v) => v.startsWith('http://127.0.0.1:' + port + '/?token='))
  }
  assert.ok(entry, 'DSH entry unavailable')
  app = await _electron.launch({
    executablePath: desktop,
    args: [resolve(root, 'tests/fixtures/recording-desktop.cjs')],
    env: {
      HOME: dir,
      PATH: process.env.PATH,
      STUDIO_TEST_HOME: dir,
      STUDIO_TEST_GUESTS: guests,
      STUDIO_TEST_CASE: which,
      STUDIO_TEST_CODE: code,
      STUDIO_TEST_ENTRY: entry,
    },
  })
  page = await app.firstWindow()
  await app.evaluate(({ app }) => {
    // Count main-document visits in this disposable guest only. A recorded
    // navigation following the menu click must not request the page twice.
    app.studioVisits = []
    app.on('web-contents-created', (_, wc) => {
      if (wc.getType() !== 'webview') return
      wc.on('did-navigate', (_, url, code) => {
        const visit = new URL(url)
        if (visit.hostname === 'github.com' && visit.pathname === '/trending')
          app.studioVisits.push({ page: wc.id, weekly: visit.searchParams.get('since') === 'weekly', code })
        if (visit.hostname === 'recording.example.org' && visit.pathname === '/archive')
          app.studioVisits.push({ page: wc.id, retired: true, code })
      })
    })
  })
  page.setDefaultTimeout(16000)
  const launchButton = page.getByRole('button', { name: 'Workflow Studio', exact: true })
  const onboarding = [
    /^(我知道了|Got it)$/i,
    /^(进入应用|Enter app)$/i,
    /^(开始设置|Start setup)$/i,
    /^(跳过|Skip)$/,
    /^(Continue|继续)$/i,
  ]
  for (let i = 0; i < 100; i++) {
    if ((await launchButton.isVisible()) && (await launchButton.evaluate((el) => !el.closest('[inert]')))) break
    for (const label of onboarding) {
      const control = page.getByText(label).first()
      if (!(await control.isVisible())) continue
      await control.click({ timeout: 1200 }).catch(() => {})
      break
    }
    await delay(200)
  }
  if (knowledge) await createTestLibrary(page)
  await launchButton.click()
  const studio = page.frameLocator('iframe[title="DSH Workflow Studio"]')
  await studio.getByRole('link', { name: '浏览器录制', exact: true }).first().click()
  await expect(studio.getByLabel('录制方式')).toHaveAttribute('data-value', 'builtin')
  await studio.getByRole('button', { name: 'DSH 会话录制' }).click()
  return studio
}

async function verifyRecovery(dialog, input) {
  const status = dialog.locator('aside > small')
  const count = dialog.locator('form > output')
  const chat = dialog.locator('.workflow-native-chat')
  const counter = () =>
    dialog.locator('webview').evaluate((el) => el.executeJavaScript("document.querySelector('output').innerText"))
  const send = async (text) => {
    await input.fill(text)
    await input.press('Enter')
    await expect(status).toContainText('允许点击「提交演示」', { timeout: 90000 })
  }
  await send(
    '请先用录制页工具打开 https://recording.example.org/archive ，如果返回 HTTP 404 则改为打开 https://recording.example.org/ 。这是本地演示计数器，请点击「提交演示」一次。如我取消则立即停止，不要换其他方式操作。只使用录制页工具。',
  )
  const attempts = await app.evaluate(({ app }) => app.studioVisits)
  assert.ok(
    attempts.some((v) => v.retired && v.code === 404),
    'The model skipped the failed URL',
  )
  console.log('Verified HTTP 404 and recovery to the working page')
  await page.screenshot({ path: resolve(out, 'approval.png') })
  await status.getByRole('button', { name: '取消' }).click()
  await expect(status).toContainText('已取消')
  await expect(chat).toContainText(/已完成[，,]|Completed in/i, { timeout: 60000 })
  await expect(count).toContainText('2 步')
  assert.equal(await counter(), '已执行 0 次')
  console.log('Declined first turn: zero clicks, no action recorded')
  await send(
    '现在是我新的请求。我明确授权在当前录制页点击「提交演示」一次，请调用录制页工具执行。我会在界面中允许。完成后提取正文，回复计数和完整回执。',
  )
  await status.getByRole('button', { name: '允许一次' }).click()
  await expect(status).toContainText('提取正文', { timeout: 90000 })
  await expect(chat).toContainText(code, { timeout: 90000 })
  assert.equal(await counter(), '已执行 1 次，回执 87 ' + code)
  await expect
    .poll(
      async () =>
        (await chat.innerText())
          .split(/已完成[，,]|Completed in/i)
          .slice(2)
          .join(' '),
      { timeout: 60000 },
    )
    .toContain(code)
  console.log('Allowed second turn: exact count and fresh receipt verified')
  await page.screenshot({ path: resolve(out, 'result.png') })
  await dialog.locator('.finish').click()
  await expect(dialog).toHaveCount(0)
  return []
}

async function record() {
  const dialog = page.locator('.workflow-guest')
  const input = dialog.locator('[contenteditable=true]').first()
  await input.waitFor()
  await expect(dialog.locator('aside > small')).toContainText('支持工具', { timeout: 12000 })
  await expect(input).toBeFocused()
  await expect(dialog.getByRole('button', { name: /Kimi/i }).first()).toContainText(/Kimi K3.2 Flash/i)
  if (which === 'github-ui') await changeRecordingModel(page, chosenModel, out)
  if (knowledge) await verifyLibrarySelection(page, resolve(out, 'knowledge.png'))
  console.log('Native composer ready · ' + chosenModel)
  if (which === 'recovery') return verifyRecovery(dialog, input)
  const prompt =
    which === 'github-ui'
      ? '请在录制页打开 https://github.com/trending ，通过网页的 Date range 菜单点击 This week，不要直接拼接地址。请用录制页工具提取本周榜，最终按页面顺序列出前十个仓库，每行一个完整的 owner/name。'
      : which === 'github'
        ? '打开 github 的 Trending ，查看周的 Top10 仓库'
        : '在录制页打开 https://recording.example.org/ ，新建查询，填写商品编号 AX-902，地区选择上海，勾选只看有货，点击查询库存。页面会动态刷新，若控件变化请重新观察并选择等效操作。等待查询结果，录制提取结果正文，最后告诉我库存和校验码。只使用录制页工具。'
  await input.fill(prompt)
  await input.press('Enter')
  let previous = ''
  let complete = false
  let weekly = []
  for (let i = 0; i < 240; i++) {
    await delay(1000)
    const state =
      (await dialog.locator('form > output').innerText()) +
      ' ' +
      (await dialog.locator('aside > small').innerText())
    if (state !== previous) {
      console.log(state)
      previous = state
    }
    // The prompt and tool results must not count as the final model answer.
    const transcript = await dialog.locator('.workflow-native-chat').innerText()
    const text = transcript
      .split(/已完成[，,]|Completed in/i)
      .slice(1)
      .join(' ')
    if (github) {
      if (!weekly.length && state.includes('提取正文')) {
        weekly = await dialog
          .locator('webview')
          .evaluate((el) =>
            el.executeJavaScript(
              "location.pathname==='/trending' && new URL(location.href).searchParams.get('since')==='weekly' ? Array.from(document.querySelectorAll('article h2 a')).slice(0,10).map(n=>n.getAttribute('href').slice(1)) : []",
            ),
          )
      }
      const answer = text.replace(/\s/g, '').toLowerCase()
      const ranks = weekly.map((repo) => answer.lastIndexOf(repo.toLowerCase()))
      complete = weekly.length === 10 && ranks[0] >= 0 && ranks.every((pos, i) => i === 0 || pos > ranks[i - 1])
    } else {
      complete = text.includes(code) && /\b87\b/.test(text.replaceAll(code, '')) && state.includes('提取正文')
    }
    if (complete) break
    if (state.includes('本轮未操作') || state.includes('操作结果不确定') || state.includes('已暂停自动操作'))
      throw new Error(state)
  }
  assert.ok(complete, 'Missing verified final answer')
  await delay(3000)
  console.log(
    which === 'form' ? 'Verified real answer with random stock code' : 'Verified 10/10 weekly repositories',
  )
  await page.screenshot({ path: resolve(out, 'result.png') })
  await dialog.locator('.finish').click()
  await expect(dialog).toHaveCount(0)
  return weekly
}

function includesRanking(text, weekly) {
  if (weekly.length !== 10 || new Set(weekly).size !== 10) return false
  let cursor = 0
  for (const repo of weekly) {
    const start = text.indexOf(repo.toLowerCase(), cursor)
    if (start < 0) return false
    cursor = start + repo.length
  }
  return true
}

async function replay(studio, weekly) {
  await studio
    .getByLabel('脚本名称')
    .fill(github ? 'GitHub 周榜' : which === 'form' ? '上海库存查询' : '本地演示计数')
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/api/browser/scripts') && r.request().method() === 'POST',
  )
  await studio.getByRole('button', { name: '保存脚本', exact: true }).click()
  const result = await (await saved).json()
  const steps = result.recording.steps
  console.log('Saved:', steps.map((s) => s.operation).join(', '))
  assert.equal(steps[0].operation, 'navigate')
  assert.equal(steps.at(-1).operation, 'extract-text')
  for (const [i, step] of steps.entries()) {
    if (step.operation === 'navigate' && steps[i - 1]?.operation === 'click') {
      assert.equal(step.afterAction, true, 'An action-triggered navigation must not reload the page')
      assert.equal(result.commands[i].options.afterAction, true)
    }
  }
  if (which === 'github-ui')
    assert.ok(steps.filter((step) => step.operation === 'click').length >= 2, 'Missing physical menu interactions')
  if (which === 'recovery') {
    assert.equal(steps.filter((step) => step.operation === 'click').length, 1)
    assert.ok(!steps.some((step) => step.url?.endsWith('/archive')), 'Failed HTTP probe persisted')
  }
  for (const [index, step] of steps.entries())
    if (step.operation === 'extract-text') assert.notEqual(steps[index - 1]?.operation, 'extract-text')
  if (which === 'form') {
    for (const operation of ['check', 'fill', 'select'])
      assert.equal(steps.filter((s) => s.operation === operation).length, 1)
    assert.equal(steps.filter((s) => s.operation === 'click').length, 2)
    assert.ok(steps.some((s) => s.afterAction && new URL(s.url).pathname === '/result'))
  }
  await studio.getByText('v1 已保存').waitFor()
  await expect(studio.getByLabel('录制方式')).toHaveAttribute('data-value', 'builtin')
  await studio.getByRole('button', { name: '在 DSH 内置浏览器回放' }).click()
  const reply = page.waitForResponse((r) => r.url().endsWith('/browser/recorder/replay'), { timeout: 60000 })
  await studio.getByRole('button', { name: '确认回放' }).click()
  const response = await reply
  const record = await response.json()
  console.log('Replay', response.status(), record.status, record.stepsExecuted)
  assert.ok(response.ok(), record.error?.message ?? 'Replay failed')
  assert.equal(record.status, 'SUCCESS')
  assert.equal(record.stepsExecuted, steps.length)
  const last = JSON.stringify(record.results.at(-1))
  if (which === 'form') {
    assert.ok(
      last.replace(/\s/g, '').includes('上海仓剩余41件，校验码' + code),
      'Replay did not extract updated stock',
    )
  } else if (which === 'recovery') {
    assert.ok(last.replace(/\s/g, '').includes('已执行1次，回执41' + code), 'Replay must submit once')
  } else {
    const text = last.replace(/\\n|\s/g, '').toLowerCase()
    assert.ok(includesRanking(text, weekly), 'Replay returned a different ranking')
  }
  await studio.getByText(/回放 SUCCESS/).waitFor()
  await page.screenshot({ path: resolve(out, 'replay.png') })
  console.log('Verified replay output')
  return result
}

async function runWorkflow(studio, script, weekly) {
  await studio.getByRole('link', { name: '设计器', exact: true }).first().click()
  await studio.getByLabel('工作流名称').fill(script.name + ' · 自动采集')
  const palette = studio.locator('.graph-palette')
  await palette.getByLabel('搜索节点').fill('browser')
  await palette.locator('.graph-library-item').click()
  const library = studio.locator('#script-library')
  await library.click()
  await studio.locator('.choice-list [role=option][data-value="' + script.id + '"]').click()
  await expect(library).toHaveAttribute('data-value', script.id)
  const button = (name) => studio.getByRole('button', { name, exact: true })
  await button('运行').click()
  const dialog = studio.getByRole('dialog')
  await dialog.getByLabel('执行浏览器').click()
  await studio.getByRole('option', { name: 'DSH 内置浏览器' }).click()
  await dialog.getByRole('checkbox').check()
  await button('开始运行').click()
  const card = studio.locator('.graph-card[data-state="SUCCESS"]').filter({ hasText: script.name })
  await card.click({ timeout: 55000 })
  const data = studio.getByLabel('输出数据')
  await expect(data).toContainText(script.id)
  const raw = (await data.innerText()).replace(/\\n|\s/g, '').toLowerCase()
  if (which === 'form')
    assert.ok(raw.includes('上海仓剩余63件，校验码' + code.toLowerCase()), 'Missing fresh workflow result')
  else if (which === 'recovery')
    assert.ok(raw.includes('已执行1次，回执63' + code.toLowerCase()), 'Workflow must submit once')
  else assert.ok(includesRanking(raw, weekly), 'The workflow did not output the verified ranking')
  await expect(page.locator('.workflow-guest')).toHaveCount(0)
  await data.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await delay(150)
  await page.screenshot({ path: resolve(out, 'workflow.png') })
  console.log('Verified saved script in the workflow designer and fresh node output')
}

try {
  const studio = await launch()
  const weekly = await record()
  const script = await replay(studio, weekly)
  await runWorkflow(studio, script, weekly)
  let visits = []
  if (github) {
    visits = await app.evaluate(({ app }) => app.studioVisits)
    console.log('GitHub document visits', JSON.stringify(visits))
    const weeklyVisits = visits.filter((v) => v.weekly)
    assert.equal(weeklyVisits.length, 3)
    assert.ok(weeklyVisits.every((v) => v.code === 200))
    assert.equal(weeklyVisits.length, new Set(weeklyVisits.map((v) => v.page)).size)
  }
  await writeFile(
    resolve(out, 'verification.json'),
    JSON.stringify(
      {
        scenario: which,
        completed: new Date().toISOString(),
        archiveHash,
        profile: profileName,
        model: chosenModel,
        knowledge: Boolean(knowledge),
        operations: script.recording.steps.map((s) => (s.afterAction ? 'wait-for-url' : s.operation)),
        ...(github
          ? { weekly, visits }
          : which === 'form'
            ? { stock: [87, 41, 63] }
            : { recoveredFrom: 404, declined: 0, approved: 1, replay: 1, workflow: 1 }),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  )
} catch (e) {
  if (app && github)
    console.error('GitHub document visits', await app.evaluate(({ app }) => app.studioVisits).catch(() => []))
  if (page) await page.screenshot({ path: resolve(out, 'failure.png') }).catch(() => {})
  console.error('Failed:', e.message.slice(0, 450).replace(/https?:\/\/\S+/g, '[url]'))
  process.exitCode = 1
} finally {
  if (app) await app.close().catch(() => {})
  if (host && host.exitCode === null && host.signalCode === null) {
    process.kill(-host.pid, 'SIGINT')
    for (let i = 0; i < 50 && host.exitCode === null && host.signalCode === null; i++) await delay(100)
    if (host.exitCode === null && host.signalCode === null) process.kill(-host.pid, 'SIGKILL')
  }
  await rm(dir, { recursive: true, force: true })
}
