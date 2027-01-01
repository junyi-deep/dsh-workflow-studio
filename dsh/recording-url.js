import { visibleUrl } from './recorder-script.js'

// The model and the renderer apply the same rule, including redirects and
// pages explicitly opened by the user through the recording address bar.
export function recordingUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048 || !URL.canParse(raw)) return
  const url = new URL(raw)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) ||
    /\.(localhost|local|internal|lan|home|test)$/i.test(url.hostname) ||
    visibleUrl(raw) !== url.href ||
    [...url.searchParams.keys()].some((key) => /session|signature|auth|^key$|^code$/i.test(key)) ||
    /session|access_token|authorization|api.?key/i.test(url.hash)
  )
    return
  return url.href
}
