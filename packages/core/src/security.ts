import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { mkdir, realpath, lstat } from 'node:fs/promises'
import path from 'node:path'
import { WorkflowError } from './errors.js'

export function isPrivateAddress(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0]!
  if (
    normalized === '::1' ||
    normalized === '::' ||
    normalized.startsWith('fe80:') ||
    normalized.startsWith('fc') ||
    normalized.startsWith('fd') ||
    normalized.startsWith('ff')
  )
    return true
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1]
  const encoded = normalized.match(/^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/)
  if (encoded) {
    const high = Number.parseInt(encoded[1]!, 16),
      low = Number.parseInt(encoded[2]!, 16)
    return isPrivateAddress([high >> 8, high & 255, low >> 8, low & 255].join('.'))
  }
  if (/^fe[89ab]/.test(normalized) && isIP(normalized) === 6) return true
  const ip = mapped ?? normalized
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0) ||
      a >= 224
    )
  }
  return false
}

export interface HttpSecurityOptions {
  allowedHosts?: string[]
}

export async function assertSafeUrl(value: string | URL, options: HttpSecurityOptions = {}): Promise<URL> {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new WorkflowError('Invalid HTTP URL', 'INVALID_URL')
  }
  if (!['http:', 'https:'].includes(url.protocol))
    throw new WorkflowError(`Blocked URL protocol ${url.protocol}`, 'SSRF_BLOCKED')
  if (url.username || url.password) throw new WorkflowError('Credentials in URLs are not allowed', 'SSRF_BLOCKED')
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (
    options.allowedHosts?.length &&
    !options.allowedHosts.some(
      (allowed) =>
        hostname === allowed.toLowerCase() ||
        (allowed.startsWith('*.') && hostname.endsWith(allowed.slice(1).toLowerCase())),
    )
  ) {
    throw new WorkflowError(`Host ${hostname} is not in the HTTP allow-list`, 'SSRF_BLOCKED')
  }
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === 'metadata.google.internal' ||
    hostname === '169.254.169.254' ||
    isPrivateAddress(hostname)
  ) {
    throw new WorkflowError(`Private or local address blocked: ${hostname}`, 'SSRF_BLOCKED')
  }
  if (!isIP(hostname)) {
    let addresses
    try {
      addresses = await lookup(hostname, { all: true, verbatim: true })
    } catch {
      throw new WorkflowError(`Unable to resolve HTTP host ${hostname}`, 'DNS_RESOLUTION_FAILED')
    }
    if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address)))
      throw new WorkflowError(`HTTP host resolves to a private or local address: ${hostname}`, 'SSRF_BLOCKED')
  }
  return url
}

export async function resolveConfinedPath(
  baseDirectory: string,
  requestedPath: string,
  forWrite = false,
): Promise<string> {
  const base = path.resolve(baseDirectory)
  await mkdir(base, { recursive: true })
  const baseReal = await realpath(base)
  const candidate = path.resolve(base, requestedPath)
  if (candidate !== base && !candidate.startsWith(base + path.sep))
    throw new WorkflowError('Path escapes the configured data directory', 'PATH_TRAVERSAL_BLOCKED')
  if (forWrite) {
    let current = baseReal
    for (const part of path.relative(base, candidate).split(path.sep)) {
      current = path.join(current, part)
      const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (info?.isSymbolicLink())
        throw new WorkflowError('Writes through symbolic links are not allowed', 'PATH_TRAVERSAL_BLOCKED')
      if (info?.isFile() && info.nlink > 1)
        throw new WorkflowError('Writes through hard links are not allowed', 'PATH_TRAVERSAL_BLOCKED')
    }
    return current
  } else {
    const candidateReal = await realpath(candidate).catch(() => {
      throw new WorkflowError(`File not found: ${requestedPath}`, 'FILE_NOT_FOUND')
    })
    if (candidateReal !== baseReal && !candidateReal.startsWith(baseReal + path.sep))
      throw new WorkflowError('Path traverses a symlink outside the data directory', 'PATH_TRAVERSAL_BLOCKED')
    return candidateReal
  }
  return candidate
}
