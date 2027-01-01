// An isolated window around the installed DSH Tauri browser runtime. Only the
// desktop shell's message transport is replaced, not lease or webview policy.
const { app, BrowserWindow, ipcMain, session } = require('electron')
const { join } = require('node:path')
const { readFileSync } = require('node:fs')
const { randomInt } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { BrowserGuests } = require(process.env.STUDIO_TEST_GUESTS)
app.setPath('userData', process.env.STUDIO_TEST_HOME)
app.on('web-contents-created', (_, contents) => {
  contents.on('will-prevent-unload', (event) => event.preventDefault())
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
})

function controlledSite(partition, scenario) {
  const isolated = session.fromPartition(partition)
  const template = readFileSync(
    join(__dirname, scenario === 'form' ? 'recording-stock.html' : 'recording-approval.html'),
    'utf8',
  )
  let visits = 0
  isolated.protocol.handle('https', (request) => {
    const url = new URL(request.url)
    if (url.origin !== 'https://recording.example.org' || url.pathname !== '/')
      return new Response('Not found', { status: 404 })
    // Replay must recover a changed ID and a missing label. A third visit is
    // the workflow run. Stale extraction results fail independently each time.
    const visit = visits++
    const data = template
      .replace('STOCK_LABEL', visit ? '' : '商品编号')
      .replace('STOCK_ID', 'item-' + randomInt(10000, 99999))
      .replace('STOCK_COUNT', ['87', '41', '63'][visit] ?? '0')
      .replace('STOCK_CODE', process.env.STUDIO_TEST_CODE)
    return new Response(data, {
      headers: { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store' },
    })
  })
}

app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    webPreferences: {
      webviewTag: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(__dirname, 'recording-preload.cjs'),
    },
  })
  const entry = process.env.STUDIO_TEST_ENTRY
  const owner = Object.assign(new EventEmitter(), {
    id: win.id,
    trustedOrigin: new URL(entry).origin,
    contents: win.webContents,
  })
  win.once('closed', () => owner.emit('closed'))
  const guests = new BrowserGuests({
    send: (name, { lease, url }) => {
      if (name === 'browser.openRequested') win.webContents.send(name, lease, url)
    },
  })
  guests.bind(owner)
  function check(event) {
    if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)
      throw new Error('Expected the desktop window')
  }
  let partition
  ipcMain.handle('studio:acquire', async (event, workspace) => {
    check(event)
    const handle = await guests.acquire(owner, workspace)
    if (partition && handle.partition !== partition) throw new Error('Unexpected partition change')
    const scenario = process.env.STUDIO_TEST_CASE
    if (!partition && ['form', 'recovery'].includes(scenario)) controlledSite(handle.partition, scenario)
    partition = handle.partition
    return handle
  })
  ipcMain.handle('studio:release', (event, lease) => {
    check(event)
    return guests.release(owner, lease)
  })
  win.loadURL(entry)
})
