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
export function createDesktopBrowser() {
  const server = new WebSocketServer({ noServer: true, maxPayload: 12 * 1024 * 1024 })
  const tickets = new Map()
  const runs = new Map()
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
    const connection = { socket, pending, secrets: new Set() }
    const expiry = setTimeout(() => socket.close(), 60_000)
    expiry.unref()
    function disconnect() {
      clearTimeout(expiry)
      tickets.delete(ticket)
      for (const { reject } of pending.values()) reject(disconnected())
      connection.secrets.clear()
    }
    socket.on('error', disconnect)
    socket.on('close', disconnect)
    socket.on('message', (bytes) => {
      let response
      try {
        response = JSON.parse(bytes.toString())
      } catch {
        socket.close(1003)
        return
      }
      const action = pending.get(response?.id)
      if (!action) return
      if (response.error) action.reject(new Error(String(response.error).slice(0, 300)))
      else if (response.result && typeof response.result === 'object') action.resolve(response.result)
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
    const connection = runs.get(runId)
    if (!connection || connection.socket.readyState !== WebSocket.OPEN) throw disconnected()
    const { socket, pending, secrets } = connection
    if (input.options?.replaySensitive && typeof input.value === 'string') secrets.add(input.value)
    const id = randomUUID()
    try {
      const response = await new Promise((resolve, reject) => {
        const abort = () => {
          // Never let an uncertain action complete after a retry has begun.
          socket.close()
          reject(signal?.reason instanceof Error ? signal.reason : new Error('内置浏览器操作已取消或超时。'))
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
      error.message = maskBrowserSecrets(error.message, secrets)
      throw error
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
      server.close()
      tickets.clear()
      runs.clear()
    },
  }
}
