import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { promisify } from 'node:util'
import { chromium, expect } from '@playwright/test'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'
import { unzipSync } from 'fflate'
import { verifyUi } from './ui-verification-server.mjs'

// Only a loopback practice form. The random password is supplied separately
// from normal parameters, and a hostile echo must not escape the browser.
const password = randomUUID()
const out = '.verification/script-params'
await mkdir(out, { recursive: true })
let navigations = 0
const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') return res.writeHead(204).end()
  navigations++
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(
    '<!doctype html><title>练习登录</title><input id="username"><input id="password" type="password"><select id="warehouse"><option value="sh">上海</option><option value="bj">北京</option></select><button id="submit">查询</button><div id="receipt"></div><script>' +
      "document.querySelector('#submit').onclick=()=>{ const read=s=>document.querySelector(s).value; const url=new URL(location.href); document.querySelector('#receipt').textContent=[read('#username'),read('#warehouse'),decodeURIComponent(url.pathname),url.searchParams.get('q'),read('#password')===" +
      JSON.stringify(password) +
      "?'ok':'no',read('#password')].join('|') }</script>",
  )
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = 'http://127.0.0.1:' + server.address().port + '/order/{{input.order.id}}?q={{input.search}}'
const username = 'zhou'
const search = '复核 A&B / #1'
const orderId = 'A/17'
const expected = [username, 'sh', '/order/' + orderId, search, 'ok', '[REDACTED]'].join('|')
const headers = { 'x-studio-csrf': '1' }
const timestamp = new Date().toISOString()
const action = (operation, selector, value) => ({
  operation,
  id: selector,
  locator: { kind: 'locator', value: '#' + selector },
  timestamp,
  value,
})
const recording = {
  name: '登录与库存复核',
  version: '1.0',
  startedAt: timestamp,
  initialUrl: url,
  steps: [
    { operation: 'navigate', id: 'page', url, timestamp },
    action('fill', 'username', '{{input.user.name}}'),
    action('fill', 'password', 'discard-this-value'),
    action('select', 'warehouse', '{{input.warehouse}}'),
    action('click', 'submit'),
    action('extract-text', 'receipt'),
  ],
}
try {
  await verifyUi(
    async ({ origin, service }) => {
      const browser = await chromium.launch()
      const page = await browser.newPage({ viewport: { width: 1450, height: 910 } })
      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))
      const button = (name) => page.getByRole('button', { name, exact: true })
      const api = async (path, data, status = 200) => {
        const response = await page.request.post(origin + '/api/' + path, { headers, data })
        assert.equal(response.status(), status, path + ' should return ' + status)
        const body = await response.text()
        assert(
          !body.includes(password) && !body.includes('discard-this-value'),
          path + ' exposed a replaced value',
        )
        return JSON.parse(body)
      }
      const shot = async (name) => {
        await page.mouse.move(3, 3)
        await page.waitForTimeout(350)
        await page.screenshot({ path: out + '/' + name + '.png' })
      }
      try {
        const entry = await api('browser/scripts', { recording }, 201)
        const generated = await api('browser/recorder/generate', { recording })
        assert.equal(entry.commands.length, 6)
        assert(generated.script.includes('DSH_INPUT') && generated.script.includes('DSH_STEP_3'))
        assert(!generated.script.includes('browser.close('))
        assert.equal(entry.recording.steps[2].sensitive, true)
        for (const variant of [
          { ...recording, initialUrl: 'https://{{input.server}}/login' },
          { ...recording, initialUrl: 'https:////{{input.server}}/login' },
          { ...recording, steps: [action('fill', 'username', '{{input.__proto__.key}}')] },
          { ...recording, steps: [action('fill', 'username', '{{input.password}}')] },
        ])
          await api('browser/scripts', { recording: variant }, 400)
        const replay = await api(
          'browser/recorder/replay',
          { steps: entry.recording, input: { values: { password } } },
          400,
        )
        assert.equal(replay.error.code, 'INVALID_RECORDING_INPUT')
        assert.equal(navigations, 0, 'missing values must block before opening the browser')
        // Only the test harness runs headlessly and closes its own Chromium.
        const source =
          generated.script.replace('headless: false', 'headless: true') +
          "\nif (extracted_6.replaceAll(process.env.DSH_STEP_3,'[REDACTED]') !== process.env.EXPECTED) throw Error('Unexpected receipt')\nawait browser.close()"
        await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source], {
          timeout: 30000,
          env: {
            ...process.env,
            DSH_STEP_3: password,
            EXPECTED: expected,
            DSH_INPUT: JSON.stringify({
              user: { name: username },
              order: { id: orderId },
              search,
              warehouse: 'sh',
            }),
          },
        })
        await page.goto(origin + '/recorder?scriptId=' + entry.id + '&version=1')
        await page.locator('.react-flow__node[data-id^="step-"]').nth(1).click()
        const value = page.getByLabel('输入值', { exact: true })
        await expect(value).toHaveValue('{{input.user.name}}')
        await value.fill('recorded-account')
        await button('插入脚本参数').click()
        await page.getByLabel('脚本参数名').fill('password')
        await expect(button('替换输入值')).toBeDisabled()
        await page.getByLabel('脚本参数名').fill('user.name')
        await shot('parameter')
        await button('替换输入值').click()
        await expect(value).toHaveValue('{{input.user.name}}')
        await button('在独立浏览器回放').click()
        await expect(button('确认回放')).toBeDisabled()
        for (const [name, val] of Object.entries({
          'user.name': username,
          search,
          'order.id': orderId,
          warehouse: 'sh',
        }))
          await page.getByLabel('脚本参数 ' + name, { exact: true }).fill(val)
        await page.locator('input[type=password]').fill(password)
        await shot('replay-inputs')
        const pending = page.waitForResponse((r) => r.url().endsWith('/browser/recorder/replay'))
        await button('确认回放').click()
        const result = await (await pending).json()
        assert.equal(result.status, 'SUCCESS')
        assert.equal(result.results.at(-1).text, expected)
        assert(!JSON.stringify(result).includes(password))
        await page.goto(origin + '/recorder?scriptId=' + entry.id + '&version=1')
        await button('在独立浏览器回放').click()
        await expect(page.locator('input[type=password]')).toHaveValue('')
        await expect(page.getByLabel('脚本参数 user.name')).toHaveValue('')
        await button('取消').click()

        const { services, engine } = service
        const credential = await services.credentials.create({
          name: '练习登录',
          type: 'basic-auth',
          fields: { password },
        })
        const node = {
          type: 'browser-script',
          id: 'login',
          config: {
            scriptId: entry.id,
            scriptVersion: 1,
            bindings: { password: { credentialId: credential.id, credentialField: 'password' } },
          },
          bindings: {
            inputs: [
              { name: 'search', type: 'string', value: '{{env.term}}' },
              { name: 'order', type: 'object', fields: [{ name: 'id', type: 'string', value: '{{input.id}}' }] },
              {
                name: 'user',
                type: 'object',
                fields: [{ name: 'name', type: 'string', value: '{{input.account}}' }],
              },
              { name: 'warehouse', type: 'string', value: 'sh' },
            ],
          },
        }
        const extract = await api(
          'browser/scripts',
          {
            recording: {
              ...recording,
              initialUrl: undefined,
              name: '跨脚本读取回执',
              steps: [action('extract-text', 'receipt')],
            },
          },
          201,
        )
        const nodes = [
          { type: 'manual-trigger', id: 'start' },
          node,
          {
            type: 'browser-script',
            id: 'receipt',
            config: { scriptId: extract.id, scriptVersion: 1 },
          },
          { type: 'end', id: 'end' },
        ]
        const definition = workflowDefinitionSchema.parse({
          name: '真实参数化浏览器执行',
          settings: { variables: [{ name: 'term', type: 'string', value: search, required: true }] },
          nodes: nodes.map((item, i) => ({ ...item, name: item.id, position: { x: i * 260, y: 50 } })),
          edges: nodes.slice(1).map((item, i) => ({ id: 'e' + i, source: nodes[i].id, target: item.id })),
        })
        const flow = await services.workflows.create(definition)
        const run = await engine.runWorkflow(flow.id, { id: orderId, account: username })
        assert.equal(run.state, 'SUCCESS', run.error)
        assert.deepEqual(run.nodes.find((n) => n.nodeId === 'login').output.extracted, [expected])
        assert.deepEqual(run.nodes.find((n) => n.nodeId === 'receipt').output.extracted, [expected])
        const logs = await page.request.get(origin + '/api/runs/' + run.id + '/logs')
        assert(!JSON.stringify(run).includes(password) && !(await logs.text()).includes(password))
        const bundle = await page.request.post(origin + '/api/skills/export', {
          headers,
          data: { workflowId: flow.id, expectedVersion: 1 },
        })
        assert.equal(bundle.status(), 200)
        const files = Object.values(unzipSync(await bundle.body()))
          .map((value) => Buffer.from(value).toString())
          .join('\n')
        for (const hidden of [password, credential.id, 'discard-this-value']) assert(!files.includes(hidden))
        assert(files.includes('DSH_INPUT') && files.includes('DSH_STEP_3'))
        await page.goto(origin + '/designer/' + flow.id)
        await page.locator('.graph-card').filter({ hasText: 'login' }).first().click()
        await expect(button('配置脚本参数')).toBeVisible()
        await expect(page.getByLabel('第 3 步凭据')).toContainText('练习登录')
        await shot('workflow-inputs')
        const copy = structuredClone(definition)
        copy.name = '同步缺少的字段'
        copy.nodes[1].bindings.inputs = [node.bindings.inputs[0]]
        const unsynced = await services.workflows.create(copy)
        await page.goto(origin + '/designer/' + unsynced.id)
        await page.locator('.graph-card').filter({ hasText: 'login' }).first().click()
        await button('同步脚本参数到节点输入').click()
        await expect(button('添加输入字段')).toBeVisible()
        await button('手动保存').click()
        await expect.poll(async () => (await services.workflows.get(unsynced.id)).version).toBe(2)
        const synced = (await services.workflows.get(unsynced.id)).definition.nodes[1].bindings.inputs
        assert.deepEqual(
          synced.map((f) => f.name),
          ['search', 'order', 'user', 'warehouse'],
        )
        assert.equal(synced[0].value, '{{env.term}}')
        assert.equal(synced[2].fields[0].value, '{{input.user.name}}')
        assert.deepEqual(errors, [])
        console.log(
          'Recording parameters passed · nested input, environment, URL encoding, credentials, Chromium replay, workflow, export',
        )
      } catch (error) {
        await shot('error')
        throw error
      } finally {
        await browser.close()
      }
    },
    { browser: true },
  )
} finally {
  await new Promise((done) => server.close(done))
}
