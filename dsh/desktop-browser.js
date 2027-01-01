import { browserProblem } from '@dsh-workflow/shared'
import { maskedBrowserError } from './browser-error.js'
import { recordingTools } from './recording-tool.js'
import { randomUUID } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import { maskBrowserSecrets } from '@dsh-workflow/core'

function disconnected() {
  return Object.assign(new Error('DSH 内置浏览器已断开，请在桌面工作台重新运行。'), {
    name: 'BrowserSidecarError',
    code: 'DESKTOP_DISCONNECTED',
  })
}

// A private, short-lived socket per manual launch. Only the initiating
// renderer gets its ticket. Browser commands never go on the event bus.
export function createDesktopBrowser(ctx) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 12 * 1024 * 1024 })
  const tickets = new Map()
  const runs = new Map()
  const sessions = new Map()
  let unregister
  function upgrade(request, socket, head) {
    const remote = request.socket.remoteAddress?.replace(/^::ffff:/, '')
    if (
      !['127.0.0.1', '::1'].includes(remote) ||
      !['http://' + request.headers.host, 'https://' + request.headers.host].includes(request.headers.origin)
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    server.handleUpgrade(request, socket, head, attach)
  }
  function attach(socket) {
    const ticket = randomUUID()
    const pending = new Map()
    const connection = { socket, pending, secrets: new Set(), close }
    // Invalidate the lease synchronously, before the closing handshake.
    function close(code) {
      disconnect()
      socket.close(code)
    }
    const expiry = setTimeout(close, 60_000)
    expiry.unref()
    function disconnect() {
      clearTimeout(expiry)
      tickets.delete(ticket)
      if (connection.sessionId && sessions.get(connection.sessionId)?.runId === connection.root) {
        sessions.delete(connection.sessionId)
        runs.delete(connection.root)
      }
      for (const { reject } of pending.values()) reject(disconnected())
      connection.secrets.clear()
    }
    socket.on('error', disconnect)
    socket.on('close', disconnect)
    socket.on('message', (bytes) => {
      if (socket.readyState !== WebSocket.OPEN) return
      let response
      try {
        response = JSON.parse(bytes.toString())
      } catch {
        close(1003)
        return
      }
      if (response?.recordingSession && tickets.has(ticket)) {
        const sessionId = response.recordingSession
        if (typeof sessionId !== 'string' || sessionId.length > 200 || sessions.has(sessionId)) return close(1008)
        try {
          const tools = ctx?.get?.('tools', false)
          if (!tools?.include) return close(1011)
          unregister ??= tools.include(recordingTools(sessions, execute))
          const runId = randomUUID()
          bind(ticket, runId)
          connection.sessionId = sessionId
          sessions.set(sessionId, { runId })
          socket.send(JSON.stringify({ recordingReady: true }))
        } catch {
          close(1011)
        }
        return
      }
      const action = pending.get(response?.id)
      if (!action) return
      if (response.error) {
        const safe = browserProblem(response.code)
        action.reject(
          safe
            ? Object.assign(new Error(safe), { code: response.code })
            : new Error(String(response.error).slice(0, 300)),
        )
      } else if (response.result && typeof response.result === 'object') action.resolve(response.result)
      else action.reject(disconnected())
    })
    tickets.set(ticket, (runId) => {
      clearTimeout(expiry)
      tickets.delete(ticket)
      connection.root = runId
      runs.set(runId, connection)
    })
    socket.send(JSON.stringify({ ticket }))
  }
  function bind(ticket, runId) {
    const claim = tickets.get(ticket)
    if (!claim) throw disconnected()
    claim(runId)
  }
  function closeRun(runId) {
    const connection = runs.get(runId)
    runs.delete(runId)
    if (!connection) return
    if (connection.root === runId) connection.socket.close()
    else if (connection.socket.readyState === WebSocket.OPEN)
      connection.socket.send(JSON.stringify({ release: runId }))
  }
  async function execute({ runId, signal, input }, timeoutMs) {
    signal?.throwIfAborted()
    const connection = runs.get(runId)
    if (!connection || connection.socket.readyState !== WebSocket.OPEN) throw disconnected()
    const { socket, pending, secrets } = connection
    if (input.options?.replaySensitive && typeof input.value === 'string') secrets.add(input.value)
    const id = randomUUID()
    try {
      const response = await new Promise((resolve, reject) => {
        const abort = () => {
          // Never let an uncertain action complete after a retry has begun.
          const reason =
            signal?.reason instanceof Error ? signal.reason : new Error('内置浏览器操作已取消或超时。')
          pending.get(id)?.reject(maskedBrowserError(reason, secrets))
          connection.close()
        }
        const timer = setTimeout(abort, timeoutMs + 1000)
        const finish = (callback) => (value) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          pending.delete(id)
          callback(value)
        }
        pending.set(id, { resolve: finish(resolve), reject: finish(reject) })
        signal?.addEventListener('abort', abort, { once: true })
        try {
          socket.send(JSON.stringify({ id, runId, input: { ...input, timeoutMs } }))
        } catch {
          pending.get(id).reject(disconnected())
        }
      })
      return response
    } catch (error) {
      throw maskedBrowserError(error, secrets)
    }
  }
  return {
    upgrade,
    bind,
    closeRun,
    execute,
    available: (ticket) => tickets.has(ticket),
    has: (runId) => runs.has(runId),
    mask: (runId, data) => maskBrowserSecrets(data, runs.get(runId)?.secrets ?? []),
    inherit(runId, parentId) {
      // Keep the desktop designation even after reconnect or server recovery.
      runs.set(runId, runs.get(parentId) ?? null)
    },
    close() {
      for (const socket of server.clients) socket.terminate()
      unregister?.()
      sessions.clear()
      server.close()
      tickets.clear()
      runs.clear()
    },
  }
}
