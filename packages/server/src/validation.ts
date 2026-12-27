import type { z } from 'zod'
import { StudioError } from './errors.js'

export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input)
  if (result.success) return result.data
  throw new StudioError(400, 'VALIDATION_ERROR', 'Request validation failed', {
    issues: result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
      code: issue.code,
    })),
  })
}

export function invalidAdapterResponse(feature: string, details?: unknown): StudioError {
  return new StudioError(502, 'INVALID_ADAPTER_RESPONSE', `${feature} returned an invalid response`, details)
}
