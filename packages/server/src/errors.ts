import type { ApiErrorBody } from '@dsh-workflow/shared'

const sensitiveKey = /(secret|password|passwd|token|api[-_]?key|authorization|cookie|credential|private[-_]?key)/i

/** A service error whose code and message are safe to return to an API client. */
export class StudioError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message)
    this.name = 'StudioError'
  }
}

export function notFound(resource: string, id?: string): StudioError {
  return new StudioError(404, 'NOT_FOUND', id ? `${resource} ${id} was not found` : `${resource} was not found`)
}

export function unavailable(feature: string, reason?: string): StudioError {
  return new StudioError(503, 'SERVICE_UNAVAILABLE', `${feature} is unavailable${reason ? `: ${reason}` : ''}`)
}

export function sanitizeDetails(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[truncated]'
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitizeDetails(item, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).slice(0, 100).map(([key, item]) => [
        key,
        sensitiveKey.test(key) ? '[redacted]' : sanitizeDetails(item, depth + 1),
      ]),
    )
  }
  if (typeof value === 'string') return value.slice(0, 2000)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  return String(value)
}

export function errorBody(code: string, message: string, details?: unknown): ApiErrorBody {
  const body: ApiErrorBody = { error: { code, message } }
  if (details !== undefined) body.error.details = sanitizeDetails(details)
  return body
}
