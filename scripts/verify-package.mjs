import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const verificationRoot = resolve(root, '.verification')
await mkdir(verificationRoot,{recursive:true})
const installDir = await mkdtemp(resolve(verificationRoot, 'package-install-'))
const {name,version}=JSON.parse(await readFile(resolve(root,'package.json'),'utf8'))
const tarball = resolve(root, 'artifacts', name+'-'+version+'.tgz')
const installed = resolve(installDir, 'node_modules/dsh-workflow-studio')

const install = spawnSync(process.execPath, [process.env.npm_execpath, 'install', '--prefix', installDir, '--workspaces=false', tarball, '--no-audit', '--no-fund','--registry=https://registry.npmjs.org'], {
  cwd: installDir,
  encoding: 'utf8',
  timeout: 120_000,
})
if (install.status !== 0) {
  process.stderr.write(install.stdout || '')
  process.stderr.write(install.stderr || '')
  throw new Error(`Isolated npm install failed with status ${install.status}`)
}

const host = await import(pathToFileURL(resolve(installed, 'plugin/index.js')).href)
assert.equal(host.name, 'dsh-workflow-studio')
assert.deepEqual(host.inject, ['webServer'])
assert.equal(typeof host.apply, 'function')

const routes = []
const upgrades = []
let effect
const ctx = {
  webServer: {
    getOrigin: () => 'http://127.0.0.1:7100',
    register(route) { routes.push(route); return () => {} },
    registerUpgrade(route) { upgrades.push(route); return () => {} },
  },
  effect(callback) { effect = callback() },
  on() { return () => {} },
  logger: { info() {} },
}
let dispose
try {
  host.apply(ctx, { database: ':memory:', browserDataDirectory: resolve(installDir, 'browser-artifacts') })
  dispose = await effect
  assert.equal(typeof dispose, 'function')
  assert.ok(routes.some((route) => route.kind === 'prefix' && route.path === '/workflow-studio/api'))
  assert.ok(routes.some((route) => route.kind === 'prefix' && route.path === '/workflow-studio'))
  assert.ok(upgrades.some((route) => route.path === '/workflow-studio/api/events'))
} finally {
  if (dispose) await dispose()
}

let descriptor
globalThis.window = {
  __ModuleLoader__: {
    load(value) { descriptor = value },
  },
}
try {
  await import(pathToFileURL(resolve(installed, 'dsh/client.js')).href)
} finally {
  delete globalThis.window
}
assert.equal(descriptor?.id, 'dsh-workflow-studio')
assert.equal(typeof descriptor?.factory, 'function')
const manifest = JSON.parse(await readFile(resolve(installed, 'package.json'), 'utf8'))
assert.ok(!manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
const client = descriptor.factory(() => ({
  createElement() {}, useEffect() {}, useRef() { return { current: null } }, useState(value) { return [value, () => {}] },
}))
assert.deepEqual(client.inject, ['slots', 'layout'])
assert.equal(typeof client.apply, 'function')
const registrations = new Map()
let panelId
client.apply({
  layout: { selectPanel(id) { panelId = id } },
  slots: {
    inject(_name, contribute) { return contribute() },
    register(options, component) { registrations.set(options.name, { options, component }); return () => {} },
  },
})
const registration = registrations.get('sidebar.panellist')
assert.equal(registration.options.id, 'dsh-workflow-studio')
assert.equal(registration.options.label(), 'Workflow Studio')
assert.equal(typeof registration.component, 'function')
const main = registrations.get('main')
assert.equal(main.options.key, registration.options.id)
assert.equal(typeof main.component, 'function')
main.options.inject().close()
assert.equal(panelId, null)
assert.equal(main.options.children['workflow-studio.conversation'].scope, 'session')
assert.equal(typeof registrations.get('workflow-studio.conversation').component, 'function')
assert.deepEqual([...registrations.keys()].sort(), ['main', 'sidebar.panellist', 'workflow-studio.conversation'])

const guide = await readFile(resolve(installed, 'docs/USER_GUIDE.md'), 'utf8')
assert.match(guide, /从此失败节点续跑/)
assert.match(guide, /安全接口校验|Run 归属/)

console.log(JSON.stringify({
  ok: true,
  installDir,
  hostApply: true,
  routes: routes.map((route) => route.path),
  upgrades: upgrades.map((route) => route.path),
  clientFactory: true,
  slots: [...registrations.keys()],
  latestDocs: true,
}, null, 2))
