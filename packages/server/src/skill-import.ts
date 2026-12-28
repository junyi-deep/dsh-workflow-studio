// This file is copied as text, never evaluated by Studio. The importer only
// creates resources. A downloaded package cannot set the host or supply auth.
export const importer = String.raw`import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'

const read = (name) => readFile(new URL('../references/' + name + '.json', import.meta.url), 'utf8')
const {
  values: { api },
} = parseArgs({ options: { api: { type: 'string' } } })
const { version, workflows, recordings, credentials, sources } = JSON.parse(await read('manifest'))
if (version !== 1) throw Error('不支持的 Skill 清单版本')

// Resolve all files and placeholders locally before the first write.
const recordingData = new Map()
const definitions = new Map()
const ids = new Map()
for (const key of recordings) {
  if (!/^recording-[0-9]+$/.test(key)) throw Error('录制文件名无效')
  recordingData.set(key, JSON.parse(await read(key)))
}
for (const key of workflows) {
  if (!/^workflow(?:-[0-9]+)?$/.test(key)) throw Error('工作流文件名无效')
  const definition = JSON.parse(await read(key))
  for (const node of definition.nodes) {
    const { config } = node
    if (config.scriptId && !recordingData.has(config.scriptId)) throw Error('缺少录制文件')
    if (config.workflowId && !definitions.has(config.workflowId)) throw Error('缺少子工作流或依赖顺序有误')
  }
  definitions.set(key, definition)
}
for (const { file, workflow, nodeId } of sources) {
  if (!/^code-\d+\.(?:js|ts|py)$/.test(file)) throw Error('源码文件名无效')
  const node = definitions.get(workflow).nodes.find((item) => item.id === nodeId)
  node.config.code = await readFile(new URL('../scripts/' + file, import.meta.url), 'utf8')
}
if (!api) {
  console.log(JSON.stringify({ workflows, recordings, credentials, sources, preview: true }))
  process.exit(0)
}
if (!URL.canParse(api)) throw Error('需要有效的工作台 API 地址')
const url = new URL(api)
const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
if (
  (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
  url.username ||
  url.password ||
  url.search ||
  url.hash ||
  !url.pathname.replace(/\/$/, '').endsWith('/api')
)
  throw Error('请使用回环地址或 HTTPS 的 /api 网址，不要在地址中包含密钥')
const base = url.href.replace(/\/$/, '')
let bindings
try {
  bindings = JSON.parse(process.env.STUDIO_CREDENTIALS || '{}')
} catch {
  throw Error('STUDIO_CREDENTIALS 必须是有效的 JSON 对象')
}
if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings))
  throw Error('STUDIO_CREDENTIALS 必须是有效的 JSON 对象')
const fields = new Map()
function bind(config) {
  if (!config?.credentialId) return
  const alias = config.credentialId
  if (
    !credentials.includes(alias) ||
    !Object.hasOwn(bindings, alias) ||
    typeof bindings[alias] !== 'string' ||
    !bindings[alias]
  )
    throw Error('请通过 STUDIO_CREDENTIALS 指定每个凭据别名对应的本机凭据 ID')
  if (config.credentialField) {
    const required = fields.get(alias) ?? new Set()
    required.add(config.credentialField)
    fields.set(alias, required)
  }
  config.credentialId = bindings[alias]
}
for (const definition of definitions.values()) {
  for (const { config } of definition.nodes) {
    bind(config)
    for (const binding of Object.values(config.bindings ?? {})) bind(binding)
  }
}
const headers = { 'content-type': 'application/json', 'x-studio-csrf': '1' }
if (process.env.STUDIO_TOKEN) headers.authorization = 'Bearer ' + process.env.STUDIO_TOKEN
async function request(path, body) {
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers,
    redirect: 'error',
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  })
  if (!res.ok) throw Error('导入中止，请先检查当前工作台已创建的副本。' + path + ' HTTP ' + res.status)
  return res.json()
}
if (credentials.length) {
  const available = await request('/credentials')
  for (const alias of credentials) {
    const found = available.find((item) => item.id === bindings[alias])
    if (!found) throw Error('目标工作台缺少所需凭据')
    for (const field of fields.get(alias) ?? [])
      if (!found.fields.includes(field)) throw Error('目标凭据缺少所需字段，请先检查本地绑定。')
  }
}
const scriptIds = []
const workflowIds = []
for (const [key, recording] of recordingData) {
  const saved = await request('/browser/scripts', { recording })
  ids.set(key, saved)
  scriptIds.push(saved.id)
}
for (const [key, definition] of definitions) {
  for (const { config } of definition.nodes) {
    if (config.scriptId) {
      const script = ids.get(config.scriptId)
      config.scriptId = script.id
      config.scriptVersion = script.version
    }
    if (config.workflowId) config.workflowId = ids.get(config.workflowId).id
  }
  const saved = await request('/workflows', { definition })
  ids.set(key, saved)
  workflowIds.push(saved.id)
}
console.log(JSON.stringify({ workflowId: ids.get('workflow')?.id, workflowIds, scriptIds }))
`
