import { chooseOption } from './choose-option.mjs'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

// Simulate the DSH 0.3 theme contract without reading a system installation or a user profile.
const host = `<!doctype html><html style="color-scheme: light"><head><style>
  body { --dsw-alias-button-primary-fill: #0f1115; --dsw-alias-link: #4176e6 }
  body[data-ds-dark-theme] { --dsw-alias-button-primary-fill: #f9fafb; --dsw-alias-link: #7aaaff }
</style></head><body>
  <iframe width="1400" height="860" src="/workflow-studio/settings"></iframe>
</body></html>`

await verifyUi(async ({ origin }) => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.setDefaultTimeout(8000)
    await page.goto(origin + '/settings')
    const toggle = page.getByRole('button', { name: '切换到深色模式' })
    await toggle.focus()
    await page.locator('#studio-tip').waitFor()
    assert.equal(await page.locator('#studio-tip').textContent(), '切换到深色模式')
    await toggle.click()
    await page.reload()
    await page.locator('html[data-theme=dark][data-theme-source=dark]').waitFor()
    assert.equal(await page.evaluate(() => localStorage.getItem('dsh-theme')), null)
    const preference = page.getByRole('combobox', { name: '界面主题' })
    await chooseOption(preference, 'system')
    await page.locator('html[data-theme=light]').waitFor()
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.locator('html[data-theme=dark]').waitFor()
    await chooseOption(preference, 'dark')

    // The light host must take priority over both the saved dark preference and system mode.
    await page.addInitScript(() => {
      if (window.parent !== window) window.__DSH_WORKFLOW_HOSTED__ = true
    })
    await page.route('**/theme-host', (route) => route.fulfill({ contentType: 'text/html', body: host }))
    await page.goto(origin + '/theme-host')
    const frame = page.frameLocator('iframe')
    const token = (key) =>
      frame.locator('html').evaluate((element, key) => getComputedStyle(element).getPropertyValue(key).trim(), key)
    await frame.locator('html[data-theme=light][data-theme-source=dsh]').waitFor()
    await frame.getByText(/跟随 DSH（浅色）/).waitFor()
    assert.equal(await frame.getByRole('combobox', { name: '界面主题' }).count(), 0)
    assert.equal(await token('--yi-accent'), '#0f1115')
    await page.evaluate(() => {
      const skin = document.createElement('style')
      skin.id = 'skin'
      skin.textContent = 'body { --tint: #bf6446; --dsw-alias-link: var(--tint); --dsw-font-family: Georgia; }'
      document.head.appendChild(skin)
    })
    assert.equal(await token('--yi-brand'), '#bf6446')
    assert.equal(await frame.locator('body').evaluate((el) => getComputedStyle(el).fontFamily), 'Georgia')
    await page.evaluate(() => document.getElementById('skin').remove())
    assert.equal(await token('--yi-brand'), '#4176e6')
    assert.notEqual(await token('--yi-font-body'), 'Georgia')

    // Switch modes with an actual editor open. Its unsaved draft must survive both changes.
    await frame.getByRole('link', { name: '设计器', exact: true }).click()
    const sample = fileURLToPath(new URL('../examples/03-loop-items.json', import.meta.url))
    await frame.locator('input[type="file"]').setInputFiles(sample)
    await frame.locator('.react-flow__node').filter({ hasText: 'Current item' }).click()
    const button = (name) => frame.getByRole('button', { name, exact: true })
    await button('JSON').click()
    await button('在高级编辑器中打开 · 节点配置 JSON').click()
    const editor = frame.locator('.monaco-editor.vs textarea').first()
    await editor.waitFor({ state: 'attached', timeout: 20000 })
    await editor.focus()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await page.keyboard.insertText('{"draft":"survives"}')
    const changeMode = (dark) =>
      page.evaluate((dark) => {
        document.body.toggleAttribute('data-ds-dark-theme', dark)
        document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
      }, dark)
    await changeMode(true)
    await frame.locator('.monaco-editor.vs-dark').first().waitFor()
    assert.equal(await token('--yi-brand'), '#7aaaff')
    assert.equal(await token('--yi-accent'), '#f9fafb')
    await changeMode(false)
    await editor.waitFor({ state: 'attached' })
    await button('应用到表单').click()
    await frame.getByRole('dialog').waitFor({ state: 'hidden' })
    const value = await frame.getByLabel('节点配置 JSON', { exact: true }).inputValue()
    assert.deepEqual(JSON.parse(value), { draft: 'survives' })
    assert.equal(await page.evaluate(() => localStorage.getItem('studio:theme')), 'dark')
    assert.deepEqual(errors, [])
    console.log('Verified standalone theme, DSH live theme and style overrides, and open Monaco drafts.')
  } finally {
    await browser.close()
  }
})
