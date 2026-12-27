import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
assert.equal(manifest.icon, './icon.svg')
assert.ok(lstatSync(resolve(root, 'icon.svg')).size <= 256 * 1024, 'DSH icon size limit exceeded')
const artifacts = resolve(root, 'artifacts')
const required = new Set(['package.json', ...manifest.files.filter((name) => !name.includes('*'))])
const asset = /^plugin\/ui\/assets\/[a-z0-9_.-]+-[a-z0-9_-]{8}\.(?:js|css)$/i
const privatePath =
  /(?:\/(?:Users|home)\/[^/\s]+\/|\/(?:private\/)?var\/folders\/|[a-z]:[\\/]+Users[\\/]+|file:\/\/\/|\/private\/tmp\/)/i
const secret = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|ghp_|xoxb-)[a-zA-Z0-9_-]{24,}|[?&]token=[a-zA-Z0-9_-]{24,}/

for (const name of [
  'icon.svg',
  'plugin/index.js',
  'plugin/ui/index.html',
  'plugin/ui/THIRD-PARTY-NOTICES.md',
  'dsh/client.js',
  'cordis.patch.yml',
  'schemas/workflow-v1.schema.json',
  'README.md',
  'LICENSE',
  'CREDITS.md',
]) {
  assert.ok(required.has(name), 'Missing release entry in package.json: ' + name)
}
assert.ok(!Object.values(manifest.dependencies).some((version) => /^(file|link|workspace):/.test(version)))

function checkFile(name) {
  const file = resolve(root, name)
  assert.ok(
    lstatSync(file, { throwIfNoEntry: false })?.isFile(),
    'Missing ' + name + '. Run npm run build && npm run schema.',
  )
  const text = readFileSync(file, 'utf8')
  assert.ok(!text.includes(root) && !privatePath.test(text), 'Local filesystem path in ' + name)
  assert.ok(!secret.test(text), 'Possible embedded secret in ' + name)
}
for (const name of required) checkFile(name)

// Stage privately. A failed check never replaces the previous verified archive.
mkdirSync(artifacts, { recursive: true })
const staging = mkdtempSync(resolve(artifacts, '.pack-'))
try {
  const command = spawnSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['pack', '.', '--ignore-scripts', '--workspaces=false', '--pack-destination', staging, '--json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
  )
  if (command.status !== 0) throw Error(command.stderr || command.stdout || String(command.error))
  const json = JSON.parse(command.stdout)
  const info = Array.isArray(json) ? json[0] : (json[manifest.name] ?? json)
  const entries = new Set(info.files.map((file) => file.path))
  for (const name of required) assert.ok(entries.has(name), 'Tarball missing ' + name)
  for (const name of entries) {
    if (required.has(name)) continue
    assert.ok(asset.test(name), 'Unexpected file in release: ' + name)
    checkFile(name)
  }
  assert.ok(
    [...entries].some((name) => asset.test(name) && name.endsWith('.js')),
    'Missing UI JavaScript bundle',
  )
  assert.ok(
    [...entries].some((name) => asset.test(name) && name.endsWith('.css')),
    'Missing UI stylesheet',
  )
  assert.equal(info.filename, manifest.name + '-' + manifest.version + '.tgz')
  renameSync(resolve(staging, info.filename), resolve(artifacts, info.filename))
  console.log('Created artifacts/' + info.filename + ' (' + info.entryCount + ' files, ' + info.size + ' bytes)')
} finally {
  rmSync(staging, { recursive: true, force: true })
}
