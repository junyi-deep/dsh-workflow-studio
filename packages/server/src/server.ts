import { registerRecordingAssistant } from './recording-assistant.js'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import Fastify, { LogController, type FastifyInstance } from 'fastify'
import cors from '@fastify/cors'
import websocket from '@fastify/websocket'
import type { WebSocket } from 'ws'
import { registerCopilotRoutes } from './copilot.js'
import { errorBody, StudioError } from './errors.js'
import { registerLibraryRoutes } from './library.js'
import { registerRestRoutes } from './routes.js'
import { configureSecurity, isAllowedOrigin } from './security.js'
import type { StudioServerOptions, StudioServices } from './types.js'

function incomingRequestId(request: IncomingMessage): string {
  const value = request.headers['x-request-id']
  return typeof value === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value) ? value : randomUUID()
}

export function createStudioServer(services: StudioServices, options: StudioServerOptions = {}): FastifyInstance {
  const bodyLimit = options.bodyLimit ?? 1024 * 1024
  if (!Number.isInteger(bodyLimit) || bodyLimit < 1024)
    throw new Error('bodyLimit must be an integer of at least 1024 bytes')

  const app = Fastify({
    http2: false,
    logger: options.logger ?? false,
    bodyLimit,
    genReqId: incomingRequestId,
    trustProxy: false,
    logController: new LogController({ disableRequestLogging: true }),
  })

  configureSecurity(app, options)
  const clients = new Map<WebSocket, () => void>()

  void app.register(async (api) => {
    await api.register(cors, {
      origin: (origin, callback) => callback(null, !origin || isAllowedOrigin(origin, options.allowedOrigins)),
      credentials: false,
      methods: ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'content-type',
        'authorization',
        'x-request-id',
        'idempotency-key',
        'x-workflow-trigger',
        options.csrfHeader ?? 'x-studio-csrf',
      ],
      exposedHeaders: ['x-request-id'],
      maxAge: 600,
    })
    await api.register(websocket, {
      options: {
        maxPayload: 64 * 1024,
        handleProtocols: (protocols) => (protocols.has('studio') ? 'studio' : false),
      },
    })

    registerRestRoutes(api, services)
    registerLibraryRoutes(api, services, options.bodyLimit)
    registerRecordingAssistant(api, services)
    registerCopilotRoutes(api, services, options)

    api.get('/api/events', { websocket: true }, (socket, request) => {
      socket.send(
        JSON.stringify({ type: 'ready', requestId: String(request.id), timestamp: new Date().toISOString() }),
      )

      let closed = false
      let unsubscribe: (() => void) | undefined
      const heartbeat = setInterval(() => {
        if (socket.readyState === socket.OPEN) socket.ping()
      }, 30_000)
      heartbeat.unref()

      const cleanup = (): void => {
        closed = true
        clearInterval(heartbeat)
        clients.delete(socket)
        unsubscribe?.()
        unsubscribe = undefined
      }
      clients.set(socket, cleanup)
      socket.on('close', cleanup)
      socket.on('error', cleanup)

      if (!services.events) {
        socket.send(JSON.stringify(errorBody('SERVICE_UNAVAILABLE', 'Execution events are unavailable')))
        socket.close(1011, 'Events unavailable')
        return
      }

      Promise.resolve(
        services.events.subscribe((event) => {
          if (!closed && socket.readyState === socket.OPEN) socket.send(JSON.stringify(event))
        }),
      )
        .then((dispose) => {
          if (closed) dispose()
          else unsubscribe = dispose
        })
        .catch(() => {
          if (!closed && socket.readyState === socket.OPEN) {
            socket.send(JSON.stringify(errorBody('SERVICE_UNAVAILABLE', 'Execution events are unavailable')))
            socket.close(1011, 'Events unavailable')
          }
        })
    })
  })

  app.setNotFoundHandler((_request, reply) => {
    void reply.code(404).send(errorBody('NOT_FOUND', 'Route not found'))
  })

  app.setErrorHandler((error, request, reply) => {
    if (reply.sent) return
    if (error instanceof StudioError) {
      void reply.code(error.statusCode).send(errorBody(error.code, error.message, error.details))
      return
    }

    const transportError = error as { statusCode?: unknown; code?: unknown }
    const statusCode = typeof transportError.statusCode === 'number' ? transportError.statusCode : 500
    if (statusCode === 413 || transportError.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      void reply.code(413).send(errorBody('PAYLOAD_TOO_LARGE', 'Request body is too large'))
      return
    }
    if (statusCode === 415 || transportError.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      void reply.code(415).send(errorBody('UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json'))
      return
    }
    if (statusCode >= 400 && statusCode < 500) {
      void reply.code(statusCode).send(errorBody('BAD_REQUEST', 'Malformed request'))
      return
    }

    request.log.error({ err: error, requestId: String(request.id) }, 'Unhandled API error')
    void reply.code(500).send(errorBody('INTERNAL_ERROR', 'Internal server error'))
  })

  app.addHook('onClose', async () => {
    for (const [client, cleanup] of clients) {
      cleanup()
      client.terminate()
    }
    clients.clear()
    await services.close?.()
  })

  return app
}
