import { timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { errorBody } from './errors.js'
import type { StudioServerOptions } from './types.js'

export const DEFAULT_CSRF_HEADER = 'x-studio-csrf'

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (normalized === 'localhost' || normalized === '::1') return true
  const octets = normalized.split('.').map(Number)
  return (
    octets.length === 4 &&
    octets[0] === 127 &&
    octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)
  )
}

function hostnameFromHostHeader(host: string): string | null {
  if (/[\\/@?#]/.test(host)) return null
  try {
    const url = new URL(`http://${host}`)
    return url.hostname
  } catch {
    return null
  }
}

export function isAllowedOrigin(origin: string, additionalOrigins: string[] = []): boolean {
  if (additionalOrigins.includes(origin)) return true
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol) && isLoopbackHostname(url.hostname) && url.origin === origin
  } catch {
    return false
  }
}

function tokenMatches(actual: string | undefined, expected: string): boolean {
  if (!actual?.startsWith('Bearer ')) return false
  const provided = Buffer.from(actual.slice(7))
  const required = Buffer.from(expected)
  return provided.length === required.length && timingSafeEqual(provided, required)
}

function socketToken(request: FastifyRequest): string | undefined {
  if (request.headers.upgrade?.toLowerCase() !== 'websocket') return
  const [protocol, bearer] = (request.headers['sec-websocket-protocol'] ?? '').split(',').map((value) => value.trim())
  if (protocol !== 'studio' || !bearer?.startsWith('bearer.') || !/^[-_A-Za-z0-9]+$/.test(bearer.slice(7))) return
  return 'Bearer ' + Buffer.from(bearer.slice(7), 'base64url').toString('utf8')
}

function deny(reply: FastifyReply, status: number, code: string, message: string): void {
  void reply.code(status).send(errorBody(code, message))
}

export function configureSecurity(app: FastifyInstance, options: StudioServerOptions): string {
  const host = options.host ?? '127.0.0.1'
  if (!options.allowRemote && !isLoopbackHostname(host)) {
    throw new Error('A non-loopback host requires allowRemote: true')
  }
  if (options.allowRemote && !options.authToken) {
    throw new Error('Remote mode requires authToken')
  }
  for (const origin of options.allowedOrigins ?? []) {
    try {
      const url = new URL(origin)
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) throw new Error('invalid origin')
    } catch {
      throw new Error(`Invalid allowed origin: ${origin}`)
    }
  }

  const csrfHeader = (options.csrfHeader ?? DEFAULT_CSRF_HEADER).toLowerCase()
  if (!/^x-[a-z0-9-]+$/.test(csrfHeader)) throw new Error('csrfHeader must be an x-* HTTP header')

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', String(request.id))

    const hostHeader = request.headers.host
    const requestHostname = hostHeader ? hostnameFromHostHeader(hostHeader) : null
    if (!options.allowRemote && (!requestHostname || !isLoopbackHostname(requestHostname))) {
      deny(reply, 403, 'HOST_FORBIDDEN', 'Only loopback Host headers are allowed')
      return
    }

    const origin = request.headers.origin
    if (origin && !isAllowedOrigin(origin, options.allowedOrigins)) {
      deny(reply, 403, 'ORIGIN_FORBIDDEN', 'Origin is not allowed')
      return
    }

    const pathname = request.raw.url?.split('?', 1)[0] ?? request.url
    if (
      options.authToken &&
      request.method !== 'OPTIONS' &&
      pathname !== '/api/health' &&
      !tokenMatches(request.headers.authorization ?? socketToken(request), options.authToken)
    ) {
      deny(reply, 401, 'UNAUTHORIZED', 'A valid Bearer token is required')
      return
    }

    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) && request.headers[csrfHeader] !== '1') {
      deny(reply, 403, 'CSRF_REQUIRED', `The ${csrfHeader}: 1 header is required`)
    }
  })

  return csrfHeader
}

export function requestId(request: FastifyRequest): string {
  return String(request.id)
}
