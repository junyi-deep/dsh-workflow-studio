import { WorkflowError } from './errors.js'
import type { NodeContext } from './types.js'
function invalid(message: string): never {
  throw new WorkflowError(message, 'INVALID_NODE_CONFIG')
}
export async function requestHeaders(ctx: NodeContext) {
  const config = ctx.config
  const headers = new Headers()
  for (const [key, value] of Object.entries(config.headers ?? {})) headers.set(key, String(ctx.render(value)))
  if (!config.credentialId) return headers
  const credential = await ctx.getCredential(String(config.credentialId))
  const field = (key: string) => {
    const value = credential[key]
    return typeof value === 'string' && value ? value : invalid('凭据缺少字段 ' + key)
  }
  let scheme = config.auth
  if (!scheme || scheme === 'auto') {
    scheme = credential.username
      ? 'basic'
      : credential.accessToken
        ? 'oauth2'
        : credential.apiKey
          ? 'api-key'
          : credential.cookie
            ? 'cookie'
            : credential.token
              ? 'bearer'
              : 'custom'
  }
  switch (scheme) {
    case 'basic':
      headers.set(
        'Authorization',
        'Basic ' + Buffer.from(field('username') + ':' + field('password')).toString('base64'),
      )
      break
    case 'bearer':
    case 'oauth2':
      headers.set('Authorization', 'Bearer ' + field(scheme === 'oauth2' ? 'accessToken' : 'token'))
      break
    case 'api-key':
      headers.set(String(config.authHeader || 'X-API-Key'), field('apiKey'))
      break
    case 'cookie':
      headers.set('Cookie', field('cookie'))
      break
    case 'custom':
      headers.set(String(config.authHeader || 'Authorization'), field('value'))
      break
    default:
      invalid('不支持此认证方式')
  }
  return headers
}
export function requestBody(ctx: NodeContext, headers: Headers): BodyInit | undefined {
  const body = ctx.render(ctx.config.body)
  if (body === undefined) return
  const kind = ctx.config.bodyType
  const setType = (mime: string) => {
    if (!headers.has('content-type')) headers.set('content-type', mime)
  }
  if (kind === 'form' || kind === 'multipart') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('表单内容必须是对象')
    const fields = new FormData()
    const encoded = new URLSearchParams()
    for (const [key, value] of Object.entries(body)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (kind === 'multipart' && item && typeof item === 'object' && typeof item.base64 === 'string') {
          fields.append(
            key,
            new Blob([Buffer.from(item.base64, 'base64')], { type: item.type || 'application/octet-stream' }),
            String(item.filename ?? 'file'),
          )
        } else {
          const text = typeof item === 'object' ? JSON.stringify(item) : String(item)
          if (kind === 'form') encoded.append(key, text)
          else fields.append(key, text)
        }
      }
    }
    if (kind === 'form') {
      setType('application/x-www-form-urlencoded;charset=UTF-8')
      return encoded
    }
    headers.delete('content-type')
    return fields
  }
  if (kind === 'text') {
    setType('text/plain;charset=UTF-8')
    return String(body)
  }
  setType('application/json')
  return typeof body === 'string' && kind === undefined ? body : JSON.stringify(body)
}
