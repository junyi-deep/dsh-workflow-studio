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
  if (launch) await verifyHost(browser, launch)
} finally {
  await browser.close()
}

async function verifyWindowsPanel(browser) {
  const { page, errors } = await createSlotPage(browser)
  await page.addStyleTag({
    content: 'main { position: fixed; inset: var(--dsh-windows-titlebar-height, 0px) 0 0 240px; }',
  })
  const slots = await page.evaluate(() => {
    // The sidebar consumes the same icon in a wide row, collapsed rail and
    // customization menu. The main slot receives its own injected close action.
    const registrations = new Map()
    const contributions = new Map()
    const { h } = window
    const layout = {
      selectPanel(id) {
        window.activePanel = id
        const { options: row, component: Icon } = registrations.get('sidebar.panellist')
        const { options: panel, component: Panel } = registrations.get('main')
        const active = id === panel.key
        const entry = (key, size, wide, role) =>
          h(
            'button',
            {
              key,
              role,
              'aria-label': row.label(),
              'aria-describedby': 'host-label',
              'aria-current': active ? 'page' : undefined,
              onClick: () => layout.selectPanel(row.id),
            },
            h(Icon, { size, active }),
            wide ? row.label() : '',
          )
        window.mount.render([
          h(
            'nav',
            { key: 'sidebar', style: { position: 'fixed', top: 76, left: 8, width: 212 } },
            entry('row', 16, true),
            entry('rail', 18, false),
            entry('menu', 16, true, 'menuitem'),
          ),
          active &&
            h(Panel, {
              key: panel.key,
              usePanelInfo: (select) => select({ activePanelId: id }),
              ...panel.inject(),
            }),
        ])
      },
    }
    window.client.apply({
      layout,
      slots: {
        inject(name, callback) {
          contributions.set(name, callback)
        },
        register(options, component) {
          if (registrations.has(options.name)) throw Error('Unexpected duplicate slot')
          registrations.set(options.name, { options, component })
          return () => registrations.delete(options.name)
        },
      },
    })
    for (const name of ['sidebar.panellist', 'main']) contributions.get(name)()
    layout.selectPanel(null)
    return Array.from(registrations.keys()).sort()
  })
  assert.deepEqual(slots, ['main', 'sidebar.panellist'])
  const row = page.getByRole('button', { name: 'Workflow Studio', exact: true }).first()
  const rail = page.getByRole('button', { name: 'Workflow Studio', exact: true }).last()
  const menu = page.getByRole('menuitem', { name: 'Workflow Studio', exact: true })
  const tip = page.getByRole('tooltip').filter({ hasText: '设计、运行和排查工作流' })
  const iframe = page.locator('iframe[title="DSH Workflow Studio"]')
  assert.equal(await iframe.count(), 0)
  assert.equal(await row.locator('svg').getAttribute('width'), '16')
  assert.equal(await rail.locator('svg').getAttribute('width'), '18')
  await row.hover()
  await tip.waitFor()
  await row.evaluate((el) =>
    el.setAttribute('aria-describedby', el.getAttribute('aria-describedby') + ' new-label'),
  )
  await rail.hover()
  await tip.waitFor({ state: 'hidden' })
  assert.equal(await row.getAttribute('aria-describedby'), 'host-label new-label')
  await page.keyboard.press('Tab')
  await menu.focus()
  await tip.waitFor()
  await menu.press('Enter')
  await tip.waitFor({ state: 'hidden' })
  assert.equal(await iframe.getAttribute('src'), '/workflow-studio/')
  assert.equal(await row.getAttribute('aria-current'), 'page')
  assert.equal(await iframe.count(), 1)
  await verifyWindowsToolbar(page, { closeExpanded: true })
  assert.equal(await page.evaluate(() => window.activePanel), null)
  await row.click()
  await iframe.waitFor()
  await page.setViewportSize({ width: 320, height: 600 })
  await page.evaluate(() => {
    document.querySelector('main').style.left = '0px'
    document.documentElement.style.setProperty('--dsh-frame-leading-clearance', '160px')
  })
  const expand = page.getByRole('button', { name: '展开工作台' })
  await expand.click()
  const restore = page.getByRole('button', { name: '还原', exact: true })
  await page.mouse.move(24, 260)
  await restore.hover()
  const narrowTip = page.getByRole('tooltip').filter({ hasText: '恢复 DSH' })
  await narrowTip.waitFor()
  const narrowBox = await narrowTip.boundingBox()
  assert.ok(narrowBox.x >= 0 && narrowBox.x + narrowBox.width <= 320)
  await restore.click()
  await page.getByRole('button', { name: '关闭 Workflow Studio' }).click()
  await iframe.waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
  await page.close()
  console.log(
    'Sidebar, menu, keyboard hints, narrow drawer and Windows Tauri/Electron title-bar simulations passed.',
  )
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
  // The account dialog can also open *after* the sidebar action on 0.4.
  // Dismiss onboarding only when it actually interrupts a user interaction.
  const welcome = page.getByRole('button', { name: /^(Continue|继续)$/ }).first()
  const account = page.getByText(/^(Get started|开始使用)$/).first()
  await page.addLocatorHandler(welcome, () => welcome.click())
  await page.addLocatorHandler(account, () => page.keyboard.press('Escape'))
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
    assert.equal(await open.getAttribute('aria-current'), 'page')
    assert.equal(await iframe.count(), 1)
    // Read resolved values on the actual frame so host style plugins are included.
    const tokens = await iframe.evaluate((element) => {
      const style = getComputedStyle(element)
      return ['--dsw-alias-link', '--dsw-alias-button-primary-fill', '--dsw-alias-label-primary'].map((key) =>
        style.getPropertyValue(key).trim(),
      )
    })
    assert.ok(tokens.every(Boolean))
    const studioTheme = frame.locator('html[data-theme-source=dsh]')
    await studioTheme.waitFor()
    const resolved = () =>
      studioTheme.evaluate((element) =>
        ['--yi-brand', '--yi-accent', '--yi-ink'].map((key) =>
          getComputedStyle(element).getPropertyValue(key).trim(),
        ),
      )
    assert.deepEqual(await resolved(), tokens)
    // Exercise a host theme override without touching the user's saved preferences.
    const override = await page.addStyleTag({
      content: 'iframe[title="DSH Workflow Studio"] { --dsw-alias-link: #634fd1 !important; }',
    })
    assert.equal((await resolved())[0], '#634fd1')
    await override.evaluate((el) => el.remove())
    assert.deepEqual(await resolved(), tokens)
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
    await frame.locator('.execution-dock-title').getByText('成功', { exact: true }).waitFor()
    await page.screenshot({ path: root + 'inspector.png' })
    assert.ok(frames.includes('run.updated'))
    await page.getByRole('button', { name: '还原', exact: true }).click()
    await verifyWindowsToolbar(page)
    await frame.locator('.execution-dock-title').getByText('成功', { exact: true }).waitFor()
    assert.equal((await iframe.boundingBox()).width, docked.width)
    const close = page.getByRole('button', { name: '关闭 Workflow Studio' })
    await page.keyboard.press('Tab')
    await close.focus()
    await page.getByRole('tooltip').filter({ hasText: '关闭工作台，返回 DSH' }).waitFor()
    await close.click()
    await iframe.waitFor({ state: 'detached' })
    assert.equal(await open.getAttribute('aria-current'), null)
    assert.deepEqual(errors, [])
    console.log('DSH Slots open, host session, WebSocket, import, save, execute and close passed.')
  } catch (e) {
    console.log(errors)
    await page.screenshot({ path: root + 'issue.png' })
    throw e
  }
}
