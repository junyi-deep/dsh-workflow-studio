// Run after npm run build:runtime and npx playwright install chromium.
// The sender shuts down before import, so only the downloaded Skill can supply dependencies.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { unzipSync } from 'fflate'
import { createPlaywrightBrowserServices } from '../dsh/browser.js'
import { startStandalone } from '../packages/server/dist/standalone.js'

const exec = promisify(execFile)
const stages = ['lookup', 'packing', 'dispatch', 'receipt']
const options = ['杭州', '防震箱', '次日达', '电子签收']

async function withStudio(directory, test) {
  const browserDataDirectory = join(directory, 'browser')
  const browser = createPlaywrightBrowserServices({ dataDirectory: browserDataDirectory, headless: true })
  const token = randomUUID()
  let studio
  try {
    studio = await startStandalone({
      host: '127.0.0.1',
      port: 0,
      database: join(directory, 'workflow.sqlite'),
      masterKey: randomUUID(),
      authToken: token,
      browserDataDirectory,
      browser: browser.services,
      adapters: { browser: browser.adapter },
    })
    const api = 'http://127.0.0.1:' + studio.app.server.address().port + '/api'
    async function request(path, body, method = body ? 'POST' : 'GET') {
      const response = await fetch(api + path, {
        method,
        headers: {
          authorization: 'Bearer ' + token,
          'x-studio-csrf': '1',
          ...(body && { 'content-type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      })
      if (!response.ok)
        throw Error(method + ' ' + path + ' HTTP ' + response.status + ' ' + (await response.text()))
      return path === '/skills/export' ? response : response.json()
    }
    return await test({ api, token, request })
  } finally {
    await studio?.app.close()
    await browser.close()
  }
}

function recording(index, url) {
  const startedAt = new Date().toISOString()
  const group = 'fieldset:nth-of-type(' + (index + 1) + ') '
  const step = (operation, selector, data = {}) => ({
    id: operation,
    timestamp: startedAt,
    operation,
    locator: { kind: 'locator', value: selector },
    ...data,
  })
  return {
    name: stages[index],
    version: '1.0',
    startedAt,
    ...(index === 0 && { initialUrl: url }),
    steps: [
      step(
        'fill',
        '#ref' + index,
        index === 0 ? { sensitive: true, value: '[REDACTED]' } : { value: '{{ input.extracted[0] }}' },
      ),
      step('select', '#option' + index, { value: options[index] }),
      step('check', group + 'input[type=checkbox]'),
      step('click', group + 'button'),
      step('extract-text', '#result' + index),
    ],
  }
}

function workflow(name, steps) {
  const nodes = [['start', 'manual-trigger'], ...steps, ['end', 'end']].map(([id, type, config = {}], i) => ({
    id,
    name: id,
    type,
    config,
    position: { x: 240 * i, y: 0 },
  }))
  const edges = nodes.slice(1).map(({ id }, i) => ({ id: 'e' + i, source: nodes[i].id, target: id }))
  return { definition: { name, nodes, edges } }
}

async function exportSkill({ request, token }, fixtureUrl, temp) {
  const credential = await request('/credentials', {
    name: 'Order',
    type: 'api-key',
    fields: { apiKey: 'SO-1234' },
  })
  const save = (i) => request('/browser/scripts', { recording: recording(i, fixtureUrl) })
  const revise = (script, recording) =>
    request('/browser/scripts/' + script.id, { expectedVersion: script.version, recording }, 'PATCH')
  // The first two nodes deliberately pin different revisions of the same ID.
  // Neither should resolve to the newest revision when exported.
  const first = await save(0)
  const second = await revise(first, recording(1))
  const scripts = [first, second, await save(2), await save(3)]
  const child = await request(
    '/workflows',
    workflow('Summarize', [['summary', 'template', { template: { receipt: '{{ input.extracted[0] }}' } }]]),
  )
  const steps = scripts.map(({ id, version }, i) => [
    stages[i],
    'browser-script',
    {
      scriptId: id,
      scriptVersion: version,
      pageGroup: 'shipping',
      ...(i === 0 && { bindings: { fill: { credentialId: credential.id, credentialField: 'apiKey' } } }),
    },
  ])
  const root = await request(
    '/workflows',
    workflow('Ship', [...steps, ['report', 'subworkflow', { workflowId: child.id }]]),
  )
  const latest = await revise(second, { ...recording(2), name: 'unreferenced-revision' })
  assert.equal(latest.version, 3)
  const response = await request('/skills/export', { workflowId: root.id, expectedVersion: root.version })
  assert.equal(response.headers.get('content-type'), 'application/zip')
  const disposition = response.headers.get('content-disposition')
  assert.match(disposition, /^attachment; filename="dsh-workflow-[a-z0-9-]+\.zip"$/)
  const folder = disposition.split('"')[1].slice(0, -4)
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()))
  const senderIds = [credential.id, root.id, child.id, ...scripts.map((s) => s.id)]
  for (const [name, bytes] of Object.entries(files)) {
    assert.ok(name.startsWith(folder + '/'))
    assert.match(name, /^[a-z0-9-]+\/(?:SKILL\.md|(?:references|scripts)\/[\w-]+\.\w+)$/)
    for (const hidden of [...senderIds, token, 'SO-1234', latest.name])
      assert.ok(!Buffer.from(bytes).includes(hidden), 'Unexpected sender data in ' + name)
    const path = join(temp, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, bytes)
  }
  assert.ok(files[folder + '/SKILL.md']?.length)
  return { cwd: join(temp, folder), senderIds }
}

async function importAndRun({ api, token, request }, { cwd, senderIds }) {
  const invoke = async (args, env = {}) => {
    const result = await exec(process.execPath, ['scripts/import.mjs', ...args], { cwd, env, timeout: 30000 })
    return JSON.parse(result.stdout)
  }
  const preview = await invoke([])
  assert.equal(preview.preview, true)
  assert.equal(preview.workflows.length, 2)
  assert.equal(preview.recordings.length, 4)
  assert.equal(preview.credentials.length, 1)
  for (const name of preview.recordings) {
    assert.match(name, /^recording-\d+$/)
    await exec(process.execPath, ['--check', 'scripts/' + name + '.mjs'], { cwd, env: {}, timeout: 10000 })
  }
  const local = await request('/credentials', { name: 'Order', type: 'api-key', fields: { apiKey: 'SO-7821' } })
  const bindings = JSON.stringify({ [preview.credentials[0]]: local.id })
  const args = ['--api', api]
  await assert.rejects(invoke(args, { STUDIO_CREDENTIALS: bindings }), /HTTP 401/)
  assert.deepEqual(await request('/browser/scripts'), [])
  const { workflowId, workflowIds, scriptIds } = await invoke(args, {
    STUDIO_TOKEN: token,
    STUDIO_CREDENTIALS: bindings,
  })
  assert.equal(new Set(scriptIds).size, 4)
  assert.equal(new Set(workflowIds).size, 2)
  assert.ok(workflowIds.includes(workflowId))
  for (const id of [...workflowIds, ...scriptIds]) assert.ok(!senderIds.includes(id))
  const root = await request('/workflows/' + workflowId)
  assert.equal(root.enabled, false)
  assert.equal(root.runCount, 0)
  const config = (id) => root.definition.nodes.find((n) => n.id === id).config
  assert.equal(
    config('report').workflowId,
    workflowIds.find((id) => id !== workflowId),
  )
  assert.equal(config('lookup').bindings.fill.credentialId, local.id)
  for (const stage of stages) {
    const { scriptId, scriptVersion } = config(stage)
    assert.ok(scriptIds.includes(scriptId))
    assert.equal(scriptVersion, 1)
    assert.equal((await request('/browser/scripts/' + scriptId)).name, stage)
  }
  const child = await request('/workflows/' + config('report').workflowId)
  assert.equal(child.enabled, false)
  assert.equal(child.runCount, 0)
  const { id } = await request('/workflows/' + root.id + '/run', {
    expectedVersion: root.version,
    confirmRisk: true,
  })
  const deadline = Date.now() + 45000
  let run
  do {
    run = await request('/runs/' + id)
    if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(run.state)) break
    await sleep(100)
  } while (Date.now() < deadline)
  assert.equal(
    run.state,
    'SUCCESS',
    JSON.stringify(run.nodes.filter((n) => n.state !== 'SUCCESS').map((n) => [n.nodeId, n.state, n.error])),
  )
  const output = (nodeId) => run.nodes.find((n) => n.nodeId === nodeId).output
  const results = stages.map((stage) => output(stage).extracted[0])
  assert.deepEqual(results, ['拣货-7821', '面单-7821', '运单-7821', '已归档-7821'])
  assert.ok(output('lookup').last.pageId)
  assert.equal(new Set(stages.map((stage) => output(stage).last.pageId)).size, 1)
  assert.deepEqual(output('end'), { receipt: '已归档-7821' })
  assert.equal((await request('/workflows/' + child.id)).runCount, 1)
  console.log('Skill transfer passed', { workflows: workflowIds.length, scripts: scriptIds.length, results })
}

const page = await readFile(new URL('./fixtures/dispatch.html', import.meta.url))
const fixture = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(page)
})
const temp = await mkdtemp(join(tmpdir(), 'dsh-skill-transfer-'))
try {
  await new Promise((resolve, reject) => fixture.once('error', reject).listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + fixture.address().port + '/'
  const bundle = await withStudio(join(temp, 'sender'), (studio) => exportSkill(studio, url, temp))
  await withStudio(join(temp, 'recipient'), (studio) => importAndRun(studio, bundle))
} finally {
  await new Promise((resolve) => fixture.close(resolve))
  await rm(temp, { recursive: true, force: true })
}
