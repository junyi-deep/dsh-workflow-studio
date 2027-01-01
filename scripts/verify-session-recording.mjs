import { chromium, expect } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'

async function verifyStartupRecovery(page, frame) {
  const start = frame.getByRole('button', { name: 'DSH 会话录制' })
  await expect(frame.getByLabel('起始 URL')).toHaveValue('')
  const tip = frame.getByRole('tooltip')
  await start.hover()
  await expect(tip).toHaveText('同时打开录制页和 DSH 会话')
  await page.mouse.move(8, 8)
  await expect(tip).toHaveCount(0)
  await start.focus()
  await expect(tip).toHaveText('同时打开录制页和 DSH 会话')
  await expect(start).toHaveAccessibleDescription('同时打开录制页和 DSH 会话')
  await page.evaluate(() => {
    const bridge = window.dshDesktop.browser
    const acquire = bridge.acquire
    bridge.acquire = () =>
      new Promise((resolve) => {
        bridge.acquire = acquire
        window.replyLate = () => resolve({ lease: 'late', partition: 'fixture' })
      })
    window.released = []
    bridge.release = async (lease) => window.released.push(lease)
  })
  await start.click()
  await expect(start).toBeDisabled()
  await expect(start).toHaveAttribute('aria-busy', 'true')
  await page.clock.fastForward(12500)
  await expect(frame.getByText(/内置浏览器未响应/)).toBeVisible()
  await expect(start).toBeEnabled()
  await page.evaluate(() => window.replyLate())
  await expect.poll(() => page.evaluate(() => window.released)).toEqual(['late'])
  await expect(page.locator('.workflow-guest')).toHaveCount(0)

  // A stalled chat should allow retry without opening another browser. A late
  // response from that first chat must not attach to the recovered recording.
  await page.evaluate(() => (window.stallChat = true))
  await start.click()
  await expect(page.getByText('正在连接 DSH 会话…')).toBeVisible()
  await page.clock.fastForward(15500)
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.locator('.workflow-native-chat [contenteditable]')).toBeFocused()
  await page.evaluate(() => window.staleChat.ready(() => true, 'stale'))
  await expect(page.locator('.workflow-native-chat [contenteditable]')).toBeFocused()
  await expect(page.locator('.workflow-guest')).toHaveCount(1)
  await page.getByText('切换模型').click()
  await page.locator('.workflow-guest .finish').click()
  await expect(start).toBeEnabled()
  expect(await page.evaluate(() => window.released)).toEqual(['late', 'fixture'])
  console.log('Desktop launch timeout, late lease cleanup, native chat timeout and retry passed')
}

await verifyUi(async ({ origin }) => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const guest = await browser.newPage()
    const url = 'https://recording.example.org/'
    await guest.route('**/*', (route) =>
      route.request().url() === url
        ? route.fulfill({
            contentType: 'text/html;charset=utf-8',
            body: `<main><h1>测试页</h1>
      <button id="submit" onclick="document.querySelector('output').innerText='已提交'">提交</button>
      <button onclick="history.pushState({},'', '/next');document.querySelector('output').innerText='下一页'">继续</button>
      <button onclick="document.querySelector('output').innerText='点击次数 '+(++window.count)">刷新</button>
      <button>同名</button><button>同名</button>
      <label>编码<input placeholder="商品编号" value="PRIVATE_VALUE"></label>
      <input type="password" aria-label="PRIVATE_LABEL">
      <output>等待中</output></main><script>window.count=0</script>`,
          })
        : route.request().url() === url + 'archive'
          ? route.fulfill({ status: 404, contentType: 'text/html', body: '<main>Retired page</main>' })
          : route.abort(),
    )
    await page.exposeFunction('openGuest', async (address) => {
      return (await guest.goto(address)).status()
    })
    await page.exposeFunction('runScript', async (source) => guest.evaluate(source))
    await page.route(origin + '/host-test', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<iframe style="width:95vw;height:90vh"></iframe>' }),
    )
    // Only replace the socket and desktop IPC. Exercise bundled UI scripts
    // against a real, independently navigable Chromium page.
    await page.addInitScript(() => {
      if (window === parent) return
      window.__DSH_WORKFLOW_HOSTED__ = true
      const Socket = window.WebSocket
      window.count = 0
      window.WebSocket = class extends Socket {
        constructor(url, ...args) {
          if (!url.endsWith('?desktop=browser')) return new Socket(url, ...args)
          window.count++
          const instance = {
            readyState: Socket.OPEN,
            send(text) {
              const data = JSON.parse(text)
              if (data.recordingSession) {
                instance.onmessage({ data: JSON.stringify({ recordingReady: true }) })
              } else window.responses[data.id] = data.result
            },
            close() {
              if (instance.readyState !== Socket.OPEN) return
              instance.readyState = Socket.CLOSED
              instance.onclose()
            },
          }
          window.socket = instance
          if (!window.dropTicket)
            setTimeout(() => instance.onmessage({ data: JSON.stringify({ ticket: 'scoped' }) }), 0)
          window.dropTicket = false
          return instance
        }
      }
      window.responses = {}
    })
    await page.clock.install()
    await page.goto(origin + '/host-test')
    await page.bringToFront()
    await page.evaluate(() => {
      window.dshDesktop = {
        protocolVersion: 1,
        browser: {
          acquire: async () => ({ lease: 'fixture', partition: 'fixture' }),
          release: async () => {},
          onOpenRequested: () => () => {},
        },
      }
      const create = document.createElement.bind(document)
      document.createElement = (tag, ...args) => {
        const el = create(tag, ...args)
        if (tag !== 'webview') return el
        let address = 'about:blank'
        el.getURL = () => address
        el.isLoading = () => false
        el.loadURL = async (url) => {
          const httpResponseCode = await window.openGuest(url)
          address = url
          el.dispatchEvent(Object.assign(new Event('did-navigate'), { httpResponseCode }))
          el.dispatchEvent(new Event('dom-ready'))
        }
        el.executeJavaScript = async (source) => {
          const result = await window.runScript(source)
          if (result?.locator && window.loseResult) throw new Error('Lost result')
          return result
        }
        setTimeout(() => el.dispatchEvent(new Event('dom-ready')), 50)
        return el
      }
      const frame = document.querySelector('iframe')
      const background = document.createElement('button')
      background.style.cssText = 'position:fixed;top:0;left:0;width:18px;height:18px'
      background.onclick = () => (window.backgroundClicked = true)
      document.body.append(background)
      frame.addEventListener('workflow-recording-chat', (event) => {
        event.preventDefault()
        if (window.stallChat) {
          window.stallChat = false
          window.staleChat = event.detail
          return
        }
        window.chat = event.detail
        event.detail.ready(() => true, 'test-session')
        setTimeout(() => {
          const composer = document.createElement('div')
          composer.contentEditable = 'true'
          event.detail.mount.append(composer)
        }, 80)
        const popup = document.createElement('button')
        popup.textContent = '切换模型'
        popup.style.cssText = 'position:fixed;top:100px;left:100px;z-index:1000'
        popup.onclick = () => popup.remove()
        document.body.append(popup)
      })
      frame.src = '/workflow-studio/recorder'
    })
    const frame = page.frameLocator('iframe')
    await expect(frame.getByLabel('录制方式')).toHaveAttribute('data-value', 'builtin', { timeout: 8000 })
    await verifyStartupRecovery(page, frame)
    await frame.getByLabel('起始 URL').fill(url)
    await frame.getByRole('button', { name: 'DSH 会话录制' }).click()
    await expect(page.locator('.workflow-native-chat')).toBeVisible({ timeout: 1800 })
    await expect(page.locator('.workflow-native-chat [contenteditable]')).toBeFocused()
    await page.getByRole('button', { name: '引用步骤' }).click()
    await expect(page.getByLabel('标注内容')).toBeFocused()
    await page.locator('.workflow-mark-tools button').first().click()
    await page.mouse.click(8, 8)
    expect(await page.evaluate(() => !!window.backgroundClicked)).toBe(false)
    await page.getByText('切换模型').click({ timeout: 1500 })
    await expect(page.getByText('切换模型')).toHaveCount(0)
    const status = page.locator('.workflow-guest aside > small')
    const count = page.locator('.workflow-guest form > output')
    await expect(count).toContainText('1 步')
    console.log('One-click recording and host portal interaction passed')
    const target = page.frames().find((f) => f.url().includes('/workflow-studio/recorder'))
    const connected = await target.evaluate(() => window.count)
    expect(connected).toBe(2) // one recovered session and one new recording
    const call = async (operation, name, value) => {
      const id = await target.evaluate(
        ({ operation, name, value }) => {
          const id = crypto.randomUUID()
          const input =
            operation === 'open-and-read' ? { operation, url: name } : { operation, target: name, value }
          window.socket.onmessage({ data: JSON.stringify({ id, input }) })
          return id
        },
        { operation, name, value },
      )
      await target.waitForFunction((id) => window.responses[id], id, { timeout: 9000 })
      return target.evaluate((id) => window.responses[id], id)
    }
    const respondWith = async (code) =>
      page
        .locator('.workflow-guest webview')
        .evaluate(
          (el, status) => el.dispatchEvent(Object.assign(new Event('did-navigate'), { httpResponseCode: status })),
          code,
        )
    const missing = await call('open-and-read', url + 'archive')
    expect(missing.text).toContain('HTTP 404')
    expect(missing.text).not.toContain('Retired page')
    await expect(count).toContainText('1 步')
    const address = page.getByLabel('内置浏览器地址')
    await address.fill(url)
    await address.press('Enter')
    await expect(guest.locator('main')).toContainText('测试页')
    await expect.poll(async () => (await call('observe')).text).toContain('测试页')
    await respondWith(429)
    const limited = await call('observe')
    expect(limited.text).toContain('HTTP 429')
    expect(limited.text).not.toContain('测试页')
    await respondWith(403)
    expect((await call('observe')).text).toContain('访问权限')
    await respondWith(200)
    const read = await call('observe')
    expect(read.text).toContain('测试页')
    expect(read.text).not.toContain('PRIVATE')
    expect((await call('click', '同名')).text).toContain('多个控件同名')
    const rejected = call('click', '提交')
    await status.getByText('取消').click()
    expect((await rejected).uncertain).toBe(false)
    expect((await call('click', '提交')).text).toContain('已取消')
    expect((await call('observe')).text).toContain('等待中')
    await expect(count).toContainText('1 步')
    await page.evaluate(() => window.chat.begin())
    const moved = call('click', '提交')
    await status.getByText('允许一次').waitFor()
    await guest.locator('#submit').evaluate((el) => (el.id = 'different'))
    await status.getByText('允许一次').click()
    expect((await moved).text).toContain('目标已变化')
    await expect(guest.locator('output')).toHaveText('等待中')
    const approved = call('click', '提交')
    await status.getByText('允许一次').click()
    expect((await approved).text).toContain('已提交')
    await expect(count).toContainText('2 步')
    await page.evaluate(() => window.chat.finish())
    await expect(count).toContainText('3 步')
    await target.evaluate(() => {
      window.dropTicket = true
      window.socket.close()
    })
    await expect(status).toContainText('支持工具', { timeout: 15000 })
    expect(await target.evaluate(() => window.count)).toBe(connected + 2)
    await expect(count).toContainText('3 步')
    expect((await call('observe')).text).toContain('已提交')
    console.log('Explicit initial page, single approval, cancellation, changed targets and safe reconnect passed')
    await page.evaluate(() => (window.loseResult = true))
    const lost = await call('click', '刷新')
    expect(lost.uncertain).toBe(true)
    await target.evaluate(() => window.socket.close())
    await expect.poll(() => target.evaluate(() => window.count)).toBe(connected + 3)
    await expect(status).toContainText('已暂停')
    expect((await call('click', '刷新')).uncertain).toBe(true)
    expect((await call('observe')).text).toContain('点击次数 1')
    await expect(guest.locator('output')).toHaveText('点击次数 1')
    // A manual navigation is part of the user's recording, even on failure.
    await address.fill(url + 'archive')
    await address.press('Enter')
    await expect(count).toContainText('4 步')
    await page.locator('.workflow-guest .finish').click()
    await expect(page.locator('.workflow-guest')).toHaveCount(0)
    await page.mouse.click(8, 8)
    expect(await page.evaluate(() => window.backgroundClicked)).toBe(true)
    expect(await target.evaluate(() => window.socket.readyState)).toBe(3)
    console.log('Uncertain side effects are not repeated on reconnect. Recording stopped cleanly.')
  } finally {
    await browser.close()
  }
})
