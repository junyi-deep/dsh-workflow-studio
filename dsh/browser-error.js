import { maskBrowserSecrets } from '@dsh-workflow/core'

// AbortController can supply a read-only DOMException. Preserve the original
// cancellation when possible and never copy a potentially sensitive stack.
export function maskedBrowserError(error, secrets) {
  if (!secrets?.size || !(error instanceof Error)) return error
  const message = maskBrowserSecrets(error.message, secrets)
  if (message === error.message) return error
  const safe = new Error(message)
  safe.name = error.name
  if (error.code !== undefined) safe.code = error.code
  return safe
}
