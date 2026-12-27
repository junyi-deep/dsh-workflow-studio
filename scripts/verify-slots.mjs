// Use an isolated DSH web profile. Read the launch link privately from its log.
import { readFile, mkdir } from 'node:fs/promises'
import { chromium } from '@playwright/test'
import assert from 'node:assert/strict'
const launch = (await readFile(process.argv[2], 'utf8')).match(/http:\/\/127.0.0.1:\d+\/\?token=\S+/)?.[0]
assert.ok(launch, 'Missing web launch URL')
const browser = await chromium.launch({ headless: true })
try {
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
    await welcome.waitFor({ timeout: 4500 }).then(
      () => true,
      () => false,
    )
  )
    await welcome.click()
  if (
    await account.waitFor({ timeout: 4000 }).then(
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
      return [image.naturalWidth, image.naturalHeight, document.querySelector('link[rel="icon"]')?.href === image.src]
    })
    assert.deepEqual(brand, [64, 64, true])
    const docked = await iframe.boundingBox()
    assert.ok(docked.width >= 920 && docked.height > 810)
    // Exercise the desktop title-bar inset even when the test runner is on Linux.
    await page.evaluate(() => document.documentElement.dataset.platform = 'darwin')
    await page.getByRole('button', { name: '展开工作台' }).click()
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
    await frame.getByText('成功', { exact: true }).first().waitFor()
    assert.equal((await iframe.boundingBox()).width, docked.width)
    await page.getByRole('button', { name: '关闭 Workflow Studio' }).click()
    await iframe.waitFor({ state: 'detached' })
    assert.deepEqual(errors, [])
    console.log('DSH Slots open, host session, WebSocket, import, save, execute and close passed.')
  } catch (e) {
    console.log(errors)
    await page.screenshot({ path: root + 'issue.png' })
    throw e
  }
} finally {
  await browser.close()
}
