import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { dirname, extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startStandalone } from '@dsh-workflow/server'
import { createDshCatalogServices, createDshCopilotServices, createDshModelAdapter } from './adapters.js'
import { createPlaywrightBrowserServices } from './browser.js'
import { createDesktopBrowser } from './desktop-browser.js'
import { createDshAgentAdapters, createDshAgentDirectory } from './agents.js'
import { createDshWorkspaces } from './workspaces.js'
import { createClaudeBridge } from './claude-bridge.js'
import { createAutomation } from './automation.js'
import { createManagedSkills } from './managed-skills.js'
import { workflowDatabase } from './paths.js'

export const name = 'dsh-workflow-studio'
export const inject = ['webServer']

const PREFIX = '/workflow-studio'
const staticRoot = resolve(
  fileURLToPath(
    new URL(
      typeof __STUDIO_PACKAGED__ !== 'undefined' && __STUDIO_PACKAGED__ ? './ui/' : '../app/dist/',
      import.meta.url,
    ),
  ),
)
const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

function localPath(url, origin) {
  const parsed = new URL(url ?? '/', origin)
  return (
    `${parsed.pathname.startsWith(PREFIX) ? parsed.pathname.slice(PREFIX.length) : parsed.pathname}${parsed.search}` ||
    '/'
  )
}

function proxyRequest(req, res, port, token) {
  const headers = { ...req.headers, host: `127.0.0.1:${port}`, authorization: `Bearer ${token}` }
  // The inner server sees only this proxy's loopback address.
  const remote = req.socket?.remoteAddress?.replace(/^::ffff:/, '')
  headers['x-studio-remote'] = remote === '127.0.0.1' || remote === '::1' ? '0' : '1'
  const upstream = httpRequest(
    { host: '127.0.0.1', port, method: req.method, path: localPath(req.url, 'http://local'), headers },
    (response) => {
      res.writeHead(response.statusCode ?? 502, response.statusMessage, response.headers)
      response.pipe(res)
    },
  )
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
    res.end('{"error":{"code":"UPSTREAM_UNAVAILABLE","message":"Workflow service unavailable"}}')
  })
  req.on('aborted', () => upstream.destroy())
  res.on('close', () => {
    if (!res.writableFinished) upstream.destroy()
  })
  req.pipe(upstream)
}

function proxyUpgrade(req, socket, head, port, token) {
  const upstream = httpRequest({
    host: '127.0.0.1',
    port,
    method: 'GET',
    path: localPath(req.url, 'http://local'),
    headers: { ...req.headers, host: `127.0.0.1:${port}`, authorization: `Bearer ${token}` },
  })
  upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
    const lines = [`HTTP/1.1 ${response.statusCode ?? 101} ${response.statusMessage ?? 'Switching Protocols'}`]
    for (let index = 0; index < response.rawHeaders.length; index += 2)
      lines.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}`)
    socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    if (upstreamHead.length) socket.write(upstreamHead)
    if (head.length) upstreamSocket.write(head)
    upstreamSocket.pipe(socket).pipe(upstreamSocket)
  })
  upstream.on('response', (response) => {
    socket.end(
      `HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? 'Bad Gateway'}\r\nConnection: close\r\n\r\n`,
    )
    response.resume()
  })
  upstream.on('error', () => socket.destroy())
  socket.on('error', () => upstream.destroy())
  upstream.end()
}

async function serveStatic(req, res) {
  if (!['GET', 'HEAD'].includes(req.method ?? 'GET')) {
    res.writeHead(405, { allow: 'GET, HEAD' })
    res.end()
    return
  }
  let pathname
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://local').pathname)
  } catch {
    res.writeHead(400)
    res.end()
    return
  }
  const relative = pathname.startsWith(PREFIX) ? pathname.slice(PREFIX.length).replace(/^\/+/, '') : ''
  let filename = resolve(staticRoot, relative || 'index.html')
  if (filename !== staticRoot && !filename.startsWith(`${staticRoot}${sep}`)) {
    res.writeHead(403)
    res.end()
    return
  }
  let body
  try {
    body = await readFile(filename)
  } catch {
    if (extname(relative)) {
      res.writeHead(404)
      res.end()
      return
    }
    filename = resolve(staticRoot, 'index.html')
    try {
      body = await readFile(filename)
    } catch {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Workflow Studio has not been built')
      return
    }
  }
  if (filename.endsWith('.html')) {
    const injection = `<base href="${PREFIX}/"><script>window.__DSH_WORKFLOW_BASE__=${JSON.stringify(`${PREFIX}/api`)};window.__DSH_WORKFLOW_HOSTED__=true;</script>`
    body = Buffer.from(body.toString('utf8').replace(/<head([^>]*)>/i, `<head$1>${injection}`))
  }
  res.writeHead(200, {
    'content-type': contentTypes[extname(filename)] ?? 'application/octet-stream',
    'content-length': body.length,
    'cache-control': filename.endsWith('.html') ? 'no-store' : 'public, max-age=31536000, immutable',
  })
  res.end(req.method === 'HEAD' ? undefined : body)
}

export function apply(ctx, config = {}) {
  ctx.effect(async () => {
    const token = randomBytes(32).toString('base64url')
    // Optional services can appear after webServer. Resolve them when a
    // request arrives, keeping parent identity bound to the live registry.
    const agentOptions = { ...config.agentOptions, parent: config.parent }
    const workspaces = config.parent ? undefined : createDshWorkspaces(ctx)
    const directory = createDshAgentDirectory(ctx, { ...agentOptions, workspaces })
    const bridge = createClaudeBridge(ctx)
    const model = createDshModelAdapter(ctx, { dynamic: true, bridge })
    const forceClaude = (config.copilotEngine ?? process.env.DSH_WORKFLOW_COPILOT) === 'claude'
    const catalog = createDshCatalogServices(ctx, { directory, bridge, forceClaude })
    const copilot = createDshCopilotServices(ctx, model, { bridge, forceClaude })
    const agents = createDshAgentAdapters(ctx, { ...agentOptions, parent: directory.parent })
    const profile = ctx.get?.('profileContext', false)
    const database = workflowDatabase(config, profile)
    const automation = createAutomation(bridge, database)
    const browserDataDirectory =
      config.browserDataDirectory ??
      resolve(
        database === ':memory:' ? resolve(process.cwd(), '.dsh-workflow') : resolve(database, '..'),
        'browser-artifacts',
      )
    const desktop = createDesktopBrowser(ctx)
    const browser = createPlaywrightBrowserServices({
      desktop,
      dataDirectory: browserDataDirectory,
      allowEvaluate: config.allowBrowserEvaluate === true,
      headless: process.env.DSH_WORKFLOW_BROWSER_HEADLESS === 'true',
      recorderHeadless: process.env.DSH_WORKFLOW_RECORDER_HEADLESS === 'true',
    })
    const { app, triggerManager } = await startStandalone({
      host: '127.0.0.1',
      port: 0,
      allowRemote: true,
      authToken: token,
      allowedOrigins: [ctx.webServer.getOrigin()],
      database,
      managedSkills: createManagedSkills({ database }),
      masterKey: config.masterKey ?? process.env.DSH_WORKFLOW_MASTER_KEY,
      adapters: { model, ...agents, browser: browser.adapter },
      browser: browser.services,
      browserDataDirectory,
      dsh: {
        ...catalog,
        workspaces,
        copilot,
        automation,
        available: true,
        version: profile?.runtimeVersion ?? null,
        reason: null,
      },
    })
    const address = app.server.address()
    if (!address || typeof address === 'string') throw new Error('Workflow service did not bind a TCP port')
    const port = address.port
    const removeApi = ctx.webServer.register({
      kind: 'prefix',
      path: `${PREFIX}/api`,
      handler: (req, res) => proxyRequest(req, res, port, token),
    })
    const removeUi = ctx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler: (req, res) => serveStatic(req, res),
    })
    const removeUpgrade = ctx.webServer.registerUpgrade({
      path: `${PREFIX}/api/events`,
      handler: (req, socket, head) =>
        new URL(req.url, 'http://local').searchParams.get('desktop') === 'browser'
          ? desktop.upgrade(req, socket, head)
          : proxyUpgrade(req, socket, head, port, token),
    })
    const removeEntry = ctx.on('webserver/entry-url', (baseUrl, entries) => {
      entries.push({ label: 'workflow-studio', url: `${baseUrl}${PREFIX}/`, open: false })
    })
    let eventDisposers = []
    const synchronizeEvents = () => {
      for (const dispose of eventDisposers) dispose()
      eventDisposers = triggerManager.eventNames().map((eventName) =>
        ctx.on(eventName, (payload) => {
          triggerManager.emitEvent(eventName, payload)
        }),
      )
    }
    triggerManager.onSubscriptionsChanged = synchronizeEvents
    synchronizeEvents()
    const logger = typeof ctx.get === 'function' ? ctx.get('logger') : ctx.logger
    logger?.info?.(`DSH Workflow Studio is available at ${PREFIX}/`)
    return async () => {
      triggerManager.onSubscriptionsChanged = undefined
      for (const dispose of eventDisposers) dispose()
      removeEntry()
      removeUpgrade()
      removeUi()
      removeApi()
      desktop.close()
      await app.close()
      await browser.close()
    }
  }, 'dsh-workflow-studio: runtime')
}
