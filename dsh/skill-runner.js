import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname } from 'node:path'

const maxBody = 256 * 1024
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isId = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 256

function validRequest(body) {
  if (!isObject(body) || !isId(body.key)) return false
  if (Object.keys(body).some((k) => !['action', 'key', 'input', 'runId'].includes(k))) return false
  if (body.action === 'status') return isId(body.runId) && body.input === undefined
  if (body.runId !== undefined) return false
  if (body.action === 'describe') return body.input === undefined
  return body.action === 'run'
}

function handleRequest(token, invoke) {
  const bearer = Buffer.from('Bearer ' + token)
  return async (req, res) => {
    function send(status, value) {
      const json = JSON.stringify(value, (key, data) =>
        /password|secret|authorization|cookie|api[-_]?key|credential|token/i.test(key) ? '[已隐藏]' : data,
      )
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'close',
      })
      res.end(json.replaceAll(token, '[已隐藏]'))
    }
    if (req.method !== 'POST' || req.url !== '/invoke') return send(404, { error: '请求路径无效。' })
    const auth = Buffer.from(req.headers.authorization || '')
    if (
      req.headers.origin !== undefined ||
      req.headersDistinct.authorization?.length !== 1 ||
      auth.length !== bearer.length ||
      !timingSafeEqual(auth, bearer)
    )
      return send(403, { error: '无法验证 Skill 请求，请重新打开对应的 DSH。' })

    const tooLarge = () => send(413, { error: '请求超过 256 KiB。' })
    if (Number(req.headers['content-length']) > maxBody) return tooLarge()
    let body
    try {
      const chunks = []
      let bytes = 0
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length
        if (bytes > maxBody) return tooLarge()
        chunks.push(chunk)
      }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return send(400, { error: '请求不是有效的 JSON。' })
    }
    if (!validRequest(body)) return send(400, { error: 'Skill 调用参数无效。' })
    try {
      send(200, { result: await invoke(body) })
    } catch (error) {
      // Internal errors may include workflow inputs, credentials and paths.
      const message =
        typeof error?.publicMessage === 'string' ? error.publicMessage : '调用失败，请在 DSH 查看执行记录。'
      send(500, { error: message })
    }
  }
}

async function publish(endpoint, address) {
  const dir = dirname(endpoint)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw Error('Skill 服务目录无效。')
  const temp = endpoint + '.' + randomUUID()
  try {
    await writeFile(temp, JSON.stringify(address), { flag: 'wx', mode: 0o600 })
    await rename(temp, endpoint)
  } finally {
    await unlink(temp).catch(() => {})
  }
}

// Serialize lifecycle operations so a second start cannot orphan a listener.
export function createSkillBroker({ endpoint, invoke }) {
  let active
  let pending = Promise.resolve()
  function enqueue(fn) {
    const next = pending.then(fn)
    pending = next.catch(() => {})
    return next
  }
  return {
    start: () =>
      enqueue(async () => {
        if (active) return
        const token = randomBytes(32).toString('hex')
        const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, handleRequest(token, invoke))
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        server.unref()
        try {
          await publish(endpoint, { port: server.address().port, token })
          active = { token, server }
        } catch (error) {
          server.close()
          throw error
        }
      }),
    close: () =>
      enqueue(async () => {
        if (!active) return
        const { token, server } = active
        active = undefined
        await new Promise((done) => {
          server.close(done)
          server.closeAllConnections()
        })
        // A newer DSH process may already have published its own endpoint.
        const address = await readFile(endpoint, 'utf8')
          .then(JSON.parse)
          .catch(() => null)
        if (address?.token === token)
          await unlink(endpoint).catch((error) => {
            if (error.code !== 'ENOENT') throw error
          })
      }),
  }
}

// The installed script needs only Node. Discovery data stays in the private
// runtime directory, so a copied skill never contains a live bearer token.
export const runner = String.raw`import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { isAbsolute } from 'node:path'

const unavailable = '无法连接工作流服务。请启动安装此 Skill 的 DSH，确认工作流工作室已启用。'
const usage = '用法为 --describe、--run [--input] 或 --status <执行 ID>。--input 仅从标准输入读取 JSON。'
const maxBody = 256 * 1024
class UserError extends Error {}

async function argumentsFor(args) {
  if (!args.length || (args.length === 1 && args[0] === '--describe')) return { action: 'describe' }
  if (args.length === 2 && args[0] === '--status' && args[1].trim()) return { action: 'status', runId: args[1] }
  if (args[0] !== '--run') throw new UserError(usage)
  if (args.length === 1) return { action: 'run' }
  if (args.length !== 2 || args[1] !== '--input' || process.stdin.isTTY) throw new UserError(usage)
  const chunks = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > maxBody) throw new UserError('输入超过 256 KiB。')
    chunks.push(chunk)
  }
  let input
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch { throw new UserError('标准输入必须是有效的 JSON。') }
  return { action: 'run', input }
}

function call({ port, token }, body) {
  // One direct loopback request. Never follow a redirect or replay a run.
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, method: 'POST', path: '/invoke', agent: false,
      signal: AbortSignal.timeout(300000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, async (res) => {
      try {
        const chunks = []
        let bytes = 0
        for await (const chunk of res) {
          bytes += chunk.length
          if (bytes > 1024 * 1024) throw new UserError('执行摘要过大，请在 DSH 查看。')
          chunks.push(chunk)
        }
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8').replaceAll(token, '[已隐藏]'))
        if (res.statusCode >= 400 && typeof data?.error === 'string') throw new UserError(data.error)
        if (res.statusCode !== 200 || data?.result === undefined) throw new UserError(unavailable)
        resolve(data.result)
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', (error) => reject(error.name === 'AbortError'
      ? new UserError('等待超过 5 分钟，请在 DSH 确认执行状态，避免重复执行。')
      : error))
    req.end(body)
  })
}

try {
  const args = await argumentsFor(process.argv.slice(2))
  const { endpoint, key } = JSON.parse(await readFile(new URL('../references/target.json', import.meta.url), 'utf8'))
  if (!isAbsolute(endpoint) || !key) throw new UserError(unavailable)
  const address = JSON.parse(await readFile(endpoint, 'utf8'))
  const { port, token } = address
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{64}$/.test(token)) throw new UserError(unavailable)
  const body = JSON.stringify({ key, ...args })
  if (Buffer.byteLength(body) > maxBody) throw new UserError('请求超过 256 KiB。')
  const result = await call(address, body)
  console.log(JSON.stringify(result, null, 2))
  if (result?.state === 'FAILED' || result?.state === 'CANCELLED') {
    throw new UserError(result.state === 'FAILED' ? '执行失败，请在 DSH 查看详情。' : '执行已取消。')
  }
} catch (error) {
  console.error(error instanceof UserError ? error.message : unavailable)
  process.exitCode = 1
}
`
