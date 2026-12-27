declare global {
  interface Window {
    __DSH_WORKFLOW_BASE__?: string
    __DSH_WORKFLOW_HOSTED__?: boolean
  }
}

export const API_BASE = (import.meta.env.VITE_API_BASE ?? window.__DSH_WORKFLOW_BASE__ ?? '/api').replace(
  /\/$/,
  '',
)
export const routerBasename = window.__DSH_WORKFLOW_HOSTED__ ? '/workflow-studio' : '/'

export function eventsUrl(): string {
  const base = new URL(`${API_BASE}/events`, window.location.href)
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:'
  return base.toString()
}

export class ApiError extends Error {
  status: number
  code: string
  offline: boolean

  constructor(message: string, status = 0, code = 'NETWORK_ERROR', offline = false) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.offline = offline
  }
}

export function jsonBody(value: unknown): RequestInit {
  return { body: JSON.stringify(value) }
}

export function downloadText(filename: string, content: string, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}

export function readTextFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('文件读取失败，请重新选择。'))
    reader.readAsText(file)
  })
}

const key = 'studio:auth:' + API_BASE
export function authToken() {
  return window.__DSH_WORKFLOW_HOSTED__ ? '' : (sessionStorage.getItem(key) ?? '')
}
export function setToken(token: string) {
  if (token.trim()) sessionStorage.setItem(key, token.trim())
  else sessionStorage.removeItem(key)
  window.dispatchEvent(new Event('studio:token'))
}
export function eventsSocket() {
  const token = authToken()
  return token
    ? new WebSocket(eventsUrl(), [
        'studio',
        'bearer.' +
          btoa(String.fromCharCode(...new TextEncoder().encode(token)))
            .replaceAll('+', '-')
            .replaceAll('/', '_')
            .replace(/=+$/, ''),
      ])
    : new WebSocket(eventsUrl())
}
export async function authFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  const base = new URL(API_BASE, location.href)
  const dest = new URL(url, location.href)
  const token = authToken()
  if (
    token &&
    !headers.has('Authorization') &&
    dest.origin === base.origin &&
    dest.pathname.startsWith(base.pathname + '/')
  )
    headers.set('Authorization', 'Bearer ' + token)
  if (!['GET', 'HEAD'].includes(init.method?.toUpperCase() ?? 'GET')) headers.set('x-studio-csrf', '1')
  if (typeof init.body === 'string' && !headers.has('Content-Type'))
    headers.set('Content-Type', 'application/json')
  const response = await fetch(url, { ...init, headers })
  if (response.status === 401 && !window.__DSH_WORKFLOW_HOSTED__)
    window.dispatchEvent(new Event('studio:unauthorized'))
  return response
}
async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response
  try {
    response = await authFetch(API_BASE + path, init)
  } catch (cause) {
    if (init.signal?.aborted) throw cause
    throw new ApiError('无法连接工作流服务，请检查网络或服务状态。', 0, 'OFFLINE', true)
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new ApiError(
      body?.error?.message ?? body?.message ?? '请求失败（HTTP ' + response.status + '）',
      response.status,
      body?.error?.code ?? 'HTTP_ERROR',
    )
  }
  return response.status === 204 ? (undefined as T) : response.json()
}
export interface Page<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
}
export function apiPage<T>(path: string, page = 1, size = 20, init: RequestInit = {}) {
  const [route, params] = path.split('?')
  const query = new URLSearchParams(params)
  query.set('page', String(page))
  query.set('pageSize', String(size))
  return request<Page<T>>(route + '?' + query, init)
}
export async function apiAll<T>(path: string, init: RequestInit = {}): Promise<T[]> {
  const results: T[] = []
  for (let i = 1; ; i++) {
    const page = await apiPage<T>(path, i, 100, init)
    if (Array.isArray(page)) return page
    results.push(...page.items)
    if (!page.items.length || results.length >= page.total) return results
  }
}
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  if ((init.method ?? 'GET').toUpperCase() === 'GET' && /^\/(workflows|runs)(\?|$)/.test(path)) {
    if (!/[?&]page(Size)?=/.test(path)) return (await apiAll(path, init)) as T
    return (await request<Page<unknown>>(path, init)).items as T
  }
  return request<T>(path, init)
}
export function post<T>(path: string, value: unknown = {}, method = 'POST') {
  return api<T>(path, { method, ...jsonBody(value) })
}

export async function batchAction(action: 'retry' | 'cancel', ids: string[]) {
  const errors: string[] = []
  for (let i = 0; i < ids.length; i += 500) {
    const result = await post<{ items: { id: string; error?: { message: string } }[] }>('/runs/batch-' + action, {
      ids: ids.slice(i, i + 500),
    })
    for (const item of result.items) if (item.error) errors.push(item.id.slice(0, 8) + ' · ' + item.error.message)
  }
  return { errors, succeeded: ids.length - errors.length }
}
