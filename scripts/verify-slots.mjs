// Use an isolated DSH web profile. Read the launch link privately from its log.
import { readFile, mkdir } from 'node:fs/promises'
import { chromium } from '@playwright/test'
import { createSlotPage } from './slot-test-page.mjs'
import assert from 'node:assert/strict'
const simulated = process.argv[2] === '--simulated'
const launch = simulated
  ? undefined
  : (await readFile(process.argv[2], 'utf8')).match(/http:\/\/127.0.0.1:\d+\/\?token=\S+/)?.[0]
assert.ok(simulated || launch, 'Missing web launch URL')
const browser = await chromium.launch({ headless: true })
try {
  await verifyWindowsPanel(browser)
  await verifySessionView(browser)
  if (launch) await verifyHost(browser, launch)
} finally {
  await browser.close()
}

async function verifyWindowsPanel(browser) {
  const { page, errors } = await createSlotPage(browser)
  await page.addStyleTag({
    content: 'main { position: fixed; inset: var(--dsh-windows-titlebar-height, 0px) 0 0 240px; }',
  })
  await page.evaluate(() => {
    window.client.apply({
      inject() {},
      slots: {
        inject: (_name, callback) => callback(),
        register({ name, key }, component) {
          if (name !== 'main') return
          window.mount.render(
            window.h(component, {
              usePanelInfo: (select) => select({ activePanelId: key }),
              close: () => window.mount.render(null),
            }),
          )
        },
      },
    })
  })
  await verifyWindowsToolbar(page, { closeExpanded: true })
  assert.deepEqual(errors, [])
  await page.close()
  console.log('Windows Tauri and Electron title-bar simulations passed.')
}

async function verifyWindowsToolbar(page, { closeExpanded = false } = {}) {
  const expand = page.getByRole('button', { name: '展开工作台' })
  const restore = page.getByRole('button', { name: '还原', exact: true })
  const iframe = page.locator('iframe[title="DSH Workflow Studio"]')
  // Model native hit testing above the document. Raising the panel's z-index cannot fix overlap.
  const caption = await page.addStyleTag({
    content: `html[data-windows-titlebar]:not([data-fullscreen]) body::after {
      content: ''; position: fixed; inset: 0 0 auto; height: var(--dsh-windows-titlebar-height);
      z-index: 2147483647;
    }`,
  })
  // Tauri explicitly zeros the overlay inset. Electron uses its native caption height.
  for (const [height, chrome, fullscreen] of [
    [40, 40, false],
    [40, 0, true],
    [44, 0, false],
  ]) {
    await page.evaluate(
      ([height, chrome, fullscreen]) => {
        const root = document.documentElement
        root.dataset.windowsTitlebar = ''
        root.toggleAttribute('data-fullscreen', fullscreen)
        root.style.setProperty('--dsh-windows-titlebar-height', height + 'px')
        root.style.setProperty('--dsh-frame-chrome-top', chrome + 'px')
      },
      [height, chrome, fullscreen],
    )
    const docked = await iframe.boundingBox()
    await expand.click()
    const panel = page.getByRole('region', { name: 'DSH Workflow Studio' })
    const box = await panel.boundingBox()
    assert.equal(box.y, fullscreen ? 0 : height, 'Expanded panel must clear the native Windows caption')
    assert.equal(box.y + box.height, page.viewportSize().height)
    await page.mouse.move(100, 200)
    await restore.hover()
    await page.getByRole('tooltip').filter({ hasText: '恢复 DSH 侧栏和面板' }).waitFor()
    await restore.locator('svg').click()
    assert.deepEqual(await iframe.boundingBox(), docked)
  }
  if (closeExpanded) {
    await expand.click()
    await page.getByRole('button', { name: '关闭 Workflow Studio' }).click()
    await iframe.waitFor({ state: 'detached' })
  }
  await caption.evaluate((el) => {
    el.remove()
    const root = document.documentElement
    delete root.dataset.windowsTitlebar
    delete root.dataset.fullscreen
    root.style.removeProperty('--dsh-windows-titlebar-height')
    root.style.removeProperty('--dsh-frame-chrome-top')
  })
}

// A real cross-window postMessage round trip, with an isolated DSH composer
// double. This test never opens a user session or sends a model request.
async function verifySessionView(browser) {
  const { page, errors } = await createSlotPage(browser)
  await page.evaluate(() => {
    const slots = {}
    const editor = document.querySelector('textarea')
    window.state = { phase: 'plain', attachmentIds: [], occurrences: [] }
    window.writes = []
    const input = {
      state: { getSnapshot: () => ({ ...window.state, draft: editor.value }) },
      focus: () => editor.focus(),
      canInsertReferences: () => true,
      submit() {
        throw new Error('No automatic submission')
      },
    }
    const resolver = {
      for: () => input,
      requestDraftInitialization(binding, options) {
        if (options.whenDraftExists !== 'keep') throw new Error('Missing draft protection')
        if (editor.value) return 'preserved'
        editor.value = options.prompt
        window.writes.push(binding.sessionId)
        return 'applied'
      },
    }
    window.client.apply({
      sessions: {
        scope: () => ({ get: (key) => key === 'conversation' && { input: resolver } }),
        binding: (sessionId) => ({ sessionId }),
      },
      inject(_names, callback) {
        callback(this)
      },
      slots: {
        inject(_name, callback) {
          callback()
        },
        register(options, component) {
          slots[options.name] = component
        },
      },
    })
    window.show = (sessionId, allowed = true) =>
      window.mount.render(
        window.h(slots['conversation.view'], {
          sessionId,
          useAccess: (key) => allowed && key === 'session/prompt',
        }),
      )
    window.show('first')
  })
  const frame = page.locator('iframe[name="dsh-workflow-studio:session"]')
  const first = await frame.elementHandle()
  assert.equal(await frame.getAttribute('src'), '/workflow-studio/?dshSession=1')
  const editor = page.locator('textarea')
  const send = async (text) =>
    frame
      .contentFrame()
      .locator('body')
      .evaluate(
        (_, text) =>
          new Promise((resolve, reject) => {
            const id = crypto.randomUUID?.() ?? String(Math.random())
            const timer = setTimeout(() => reject(new Error('No draft reply')), 2000)
            const receive = (event) => {
              if (
                event.source !== parent ||
                event.origin !== location.origin ||
                event.data?.id !== id ||
                event.data.type !== 'dsh-workflow-studio:draft-result'
              )
                return
              clearTimeout(timer)
              removeEventListener('message', receive)
              resolve(event.data)
            }
            addEventListener('message', receive)
            parent.postMessage(
              { type: 'dsh-workflow-studio:draft', id, text, sessionId: 'forged' },
              location.origin,
            )
          }),
        text,
      )
  await frame
    .contentFrame()
    .locator('body')
    .evaluate(() => history.pushState({}, '', '/workflow-studio/designer/new'))
  await page.evaluate(() => {
    const data = { type: 'dsh-workflow-studio:draft', id: 'invalid', text: 'wrong source' }
    window.postMessage(data, location.origin)
    window.dispatchEvent(
      new MessageEvent('message', {
        source: document.querySelector('iframe').contentWindow,
        origin: 'https://other.test',
        data,
      }),
    )
  })
  assert.equal((await send('  ')).ok, false)
  assert.equal((await send('a'.repeat(64_001))).ok, false)
  assert.equal(await editor.inputValue(), '')
  assert.equal((await send('检查工作流')).ok, true)
  assert.equal(await editor.evaluate((el) => document.activeElement === el), true)
  assert.equal((await send('替换')).ok, false)
  assert.equal(await editor.inputValue(), '检查工作流')
  await editor.fill('')
  for (const state of [{ attachmentIds: ['file'] }, { occurrences: [{}] }, { phase: 'sending' }]) {
    await page.evaluate((state) => {
      window.state = { phase: 'plain', attachmentIds: [], occurrences: [], ...state }
    }, state)
    assert.equal((await send('替换')).ok, false)
  }
  await page.evaluate(() => {
    window.state.phase = 'plain'
    window.show('readonly', false)
  })
  await first.waitForElementState('hidden')
  assert.equal((await send('只读会话')).ok, false)
  const second = await frame.elementHandle()
  await page.evaluate(() => window.show('another'))
  await second.waitForElementState('hidden')
  assert.equal((await send('新会话草稿')).ok, true)
  assert.deepEqual(await page.evaluate(() => window.writes), ['first', 'another'])
  assert.deepEqual(errors, [])
  await page.close()
  console.log('Session view, route changes, draft isolation and input guards passed.')
}

async function verifyHost(browser, launch) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  const errors = []
  page.setDefaultTimeout(12000)
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 160)))
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url().includes('/workflow-studio/'))
      errors.push(String(r.status()) + ' ' + new URL(r.url()).pathname)
  })
  const frames = []
  page.on('websocket', (ws) => {
    if (ws.url().includes('/workflow-studio/api/events'))
      ws.on('framereceived', (e) => frames.push(JSON.parse(String(e.payload)).type))
  })
  await page.goto(launch)
  const open = page.getByRole('button', { name: 'Workflow Studio', exact: true })
  await open.waitFor({ state: 'attached' })
  const welcome = page.getByRole('button', { name: /^(Continue|继续)$/ }).first()

  const account = page.getByText(/^(Get started|开始使用)$/).first()
  // A fresh profile displays two host dialogs asynchronously after the sidebar.
  if (
    await welcome.waitFor({ timeout: 12000 }).then(
      () => true,
      () => false,
    )
  )
    await welcome.click()
  if (
    await account.waitFor({ timeout: 15000 }).then(
      () => true,
      () => false,
    )
  ) {
    await page.keyboard.press('Escape')
    await account.waitFor({ state: 'hidden' })
  }
  const root = '.verification/slots/'
  await mkdir(root, { recursive: true })
  try {
    const tip = page.getByRole('tooltip').filter({ hasText: '设计、运行和排查工作流' })
    assert.equal(await open.locator('svg[aria-hidden="true"] path').count(), 2)
    await open.screenshot({ path: root + 'launcher.png' })
    await open.hover()
    await tip.waitFor()
    await page.mouse.move(650, 320)
    await tip.waitFor({ state: 'hidden' })
    await page.keyboard.press('Tab')
    await open.focus()
    await tip.waitFor()
    await open.click()
    await tip.waitFor({ state: 'hidden' })
    const iframe = page.locator('iframe[title="DSH Workflow Studio"]')
    const frame = iframe.contentFrame()
    await frame.getByRole('heading', { name: '工作区概览' }).waitFor()
    const brand = await frame.locator('.studio-brand img').evaluate(async (image) => {
      await image.decode()
      return [
        image.naturalWidth,
        image.naturalHeight,
        document.querySelector('link[rel="icon"]')?.href === image.src,
      ]
    })
    assert.deepEqual(brand, [64, 64, true])
    const docked = await iframe.boundingBox()
    assert.ok(docked.width >= 920 && docked.height > 810)
    // Exercise the desktop title-bar inset even when the test runner is on Linux.
    await page.evaluate(() => (document.documentElement.dataset.platform = 'darwin'))
    const expand = page.getByRole('button', { name: '展开工作台' })
    await expand.hover()
    await page.getByRole('tooltip').filter({ hasText: '隐藏 DSH 侧栏' }).waitFor()
    await expand.click()
    const title = page.locator('section[aria-label="DSH Workflow Studio"] strong')
    assert.ok((await title.boundingBox()).x >= 88)
    await page.evaluate(() => delete document.documentElement.dataset.platform)
    const box = await iframe.boundingBox()
    console.log('Workspace size', box.width, box.height)
    assert.ok(box.width >= 1400 && box.height > 810)
    await frame.getByText('DSH 已连接').waitFor()
    await frame.getByText('实时更新已连接', { exact: true }).waitFor()
    await page.screenshot({ path: root + 'studio.png' })
    await frame.getByRole('link', { name: '新建工作流' }).click()
    await frame.getByLabel('工作流名称').waitFor()
    const example = new URL('../examples/04-parallel-join.json', import.meta.url)
    await frame.locator('input[type=file]').setInputFiles(example.pathname)
    await frame.locator('.react-flow__node').first().waitFor()
    await frame.getByRole('button', { name: '手动保存' }).click()
    await frame.getByText('已保存 · v1', { exact: true }).waitFor()
    await frame.getByRole('button', { name: '运行', exact: true }).click()
    await frame.getByRole('button', { name: '开始运行', exact: true }).click()
    await frame.getByText('成功', { exact: true }).first().waitFor()
    await page.screenshot({ path: root + 'inspector.png' })
    assert.ok(frames.includes('run.updated'))
    await page.getByRole('button', { name: '还原', exact: true }).click()
    await verifyWindowsToolbar(page)
    await frame.getByText('成功', { exact: true }).first().waitFor()
    assert.equal((await iframe.boundingBox()).width, docked.width)
    const close = page.getByRole('button', { name: '关闭 Workflow Studio' })
    await page.keyboard.press('Tab')
    await close.focus()
    await page.getByRole('tooltip').filter({ hasText: '关闭工作台，返回 DSH' }).waitFor()
    await close.click()
    await iframe.waitFor({ state: 'detached' })
    assert.deepEqual(errors, [])
    console.log('DSH Slots open, host session, WebSocket, import, save, execute and close passed.')
  } catch (e) {
    console.log(errors)
    await page.screenshot({ path: root + 'issue.png' })
    throw e
  }
}
