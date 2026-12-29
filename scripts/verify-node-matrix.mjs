// Run after npm run build:runtime. Uses the production engine and an isolated data directory.
// The portable examples contain no generated workflow IDs, network addresses or local file references.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Storage, WorkflowEngine } from '@dsh-workflow/core'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'

const destination = new URL('../.verification/020/matrix/', import.meta.url)
const directory = await mkdtemp(join(tmpdir(), 'dws-node-matrix-'))
const storage = new Storage(':memory:')
const engine = new WorkflowEngine(storage, undefined, { dataDirectory: directory })
const examples = new Map()
const runs = []
const successes = new Map()

function node(id, type, name, x, y, config = {}, options = {}) {
  return { id, type, name, position: { x: x * 285, y: y * 145 }, config, ...options }
}
const start = node('start', 'manual-trigger', '开始', 0, 0)
const end = (x, y) => node('end', 'end', '结束', x, y)
const template = (id, name, x, y, template, options) => node(id, 'template', name, x, y, { template }, options)
const edge = (source, target, sourceHandle, targetHandle) => ({ source, target, sourceHandle, targetHandle })
const chain = (...ids) => ids.slice(1).map((id, i) => edge(ids[i], id))
const back = (source, target) => edge(source, target, 'default', 'next')

function save(name, description, exampleInput, nodes, edges, variables = [], filename) {
  const definition = workflowDefinitionSchema.parse({
    name,
    description,
    exampleInput,
    nodes,
    edges: edges.map((item, i) => ({ ...item, id: 'e' + i })),
    category: '验收用例/通用节点',
    tags: ['端到端', '仓储'],
    settings: { variables, maxLoopIterations: 50, maxExecutionMs: filename ? 3600000 : 30000 },
  })
  const record = engine.saveWorkflow(definition)
  if (filename) examples.set(filename, record.definition)
  return record
}

function verify(record, run, failures = {}) {
  assert.equal(run.state, 'SUCCESS', record.definition.name + ' · ' + run.error)
  const passed = []
  const failed = {}
  for (const n of run.nodes) {
    if (n.state === 'SKIPPED') continue
    if (n.state === 'FAILED') {
      failed[n.nodeId] = n.output.code
      continue
    }
    assert.equal(n.state, 'SUCCESS', n.nodeId)
    successes.set(n.nodeType, (successes.get(n.nodeType) ?? 0) + 1)
    passed.push(n.nodeId)
  }
  assert.deepEqual(failed, failures)
  assert(passed.includes('end'))
  runs.push({ name: record.definition.name, passed, expectedErrors: failed })
  return run
}
async function execute(record, input = record.definition.exampleInput, failures) {
  return verify(record, await engine.runWorkflow(record.id, input), failures)
}
const result = (run, id) => run.nodes.find((n) => n.nodeId === id)
const values = (run, id) => run.nodes.filter((n) => n.nodeId === id && n.state === 'SUCCESS').map((n) => n.output)

async function consolidate() {
  const orders = [
    { warehouse: '上海', sku: '杯子,蓝色', units: 8, state: '已付' },
    { warehouse: '杭州', sku: '托盘"大号"', units: 4, state: '已付' },
    { warehouse: '上海', sku: '赠品\n第二行', units: 3, state: '已付' },
    { warehouse: '杭州', sku: '杯子,蓝色', units: 90, state: '退款' },
  ]
  const flow = save(
    '双仓订单合批与优先级复核',
    '解析带引号和换行的订单明细，分仓剔除退款行，合并后并行计算总件数和有效行数。修改环境变量 threshold 可切换加急与普通通道。',
    orders,
    [
      start,
      node('encode', 'csv', '生成 CSV', 1, 0, { operation: 'stringify' }),
      node('parse', 'csv', '还原订单明细', 2, 0, { operation: 'parse' }),
      node('fork', 'parallel', '分仓核算', 3, 0),
      node('sh', 'filter', '上海已付订单', 4, -0.6, {
        condition: 'item.warehouse === "上海" && item.state === "已付"',
      }),
      node('hz', 'filter', '杭州已付订单', 4, 0.6, {
        condition: 'item.warehouse === "杭州" && item.state === "已付"',
      }),
      node('merge', 'merge', '合并有效订单', 5, 0, { mode: 'array' }),
      node('stats', 'parallel', '并行复核', 0, 3),
      node(
        'units',
        'map',
        '逐行计算件数',
        1,
        2.4,
        { expression: 'NUMBER(item.units)' },
        {
          bindings: { outputs: [{ name: 'total', type: 'number', value: '{{SUM(output)}}', assign: 'total' }] },
        },
      ),
      template('count', '计算有效行数', 1, 3.6, '{{LENGTH(input)}}'),
      node('join', 'join', '合并两项核算', 2, 3, { mode: 'all' }),
      node('priority', 'switch', '按件数分级', 3, 3, {
        value: 'input.units.total',
        cases: [{ when: 'value >= env.threshold', branch: 'urgent' }],
      }),
      template('urgent', '安排加急出库', 4, 2.4, '加急'),
      template('regular', '安排常规出库', 4, 3.6, '常规'),
      template('receipt', '生成复核单', 5, 3, {
        priority: '{{input}}',
        units: '{{env.total}}',
        orders: '{{nodes.join.count}}',
      }),
      end(6, 3),
    ],
    [
      ...chain('start', 'encode', 'parse', 'fork', 'sh', 'merge', 'stats', 'units', 'join', 'priority'),
      ...chain('fork', 'hz', 'merge'),
      ...chain('stats', 'count', 'join'),
      edge('priority', 'urgent', 'urgent'),
      edge('priority', 'regular'),
      edge('urgent', 'receipt'),
      ...chain('regular', 'receipt', 'end'),
    ],
    [
      { name: 'threshold', type: 'number', value: '12', required: true },
      { name: 'total', type: 'number', value: '0' },
    ],
    'warehouse.json',
  )
  const expedited = await execute(flow)
  assert.deepEqual(expedited.output, { priority: '加急', units: 15, orders: 3 })
  assert.deepEqual(
    result(expedited, 'parse').output,
    orders.map((o) => ({ ...o, units: String(o.units) })),
  )
  assert.equal(result(expedited, 'regular').state, 'SKIPPED')
  const regular = await execute(flow, { $input: orders, $env: { threshold: 16 } })
  assert.deepEqual(regular.output, { priority: '常规', units: 15, orders: 3 })
  assert.equal(result(regular, 'urgent').state, 'SKIPPED')
}

async function restock() {
  const flow = save(
    '补货缺口与分批抽检',
    '逐行求补货缺口，抽检前三个货位，跳过库存充足的货位。最后逐箱包装，达到目标后提前结束。',
    [
      { sku: 'A', stock: 2, target: 8 },
      { sku: 'B', stock: 12, target: 9 },
      { sku: 'C', stock: 4, target: 6 },
    ],
    [
      start,
      node('gaps', 'loop', '逐项检查库存', 1, 0),
      template(
        'gap',
        '计算补货缺口',
        2,
        1,
        '{{input.item.target > input.item.stock ? input.item.target - input.item.stock : 0}}',
      ),
      node('samples', 'for', '抽检前三个货位', 3, 0, { count: 3 }),
      node('enough', 'if', '库存充足或无货位', 4, 1, { condition: '!nodes.gaps.results[input.index]' }),
      node('skip', 'continue', '跳过该货位', 5, 1),
      template('pick', '生成补货任务', 5, 2, {
        sku: '{{run[input.index].sku}}',
        units: '{{nodes.gaps.results[input.index]}}',
      }),
      node('boxes', 'while', '最多包装十箱', 0, 4, { condition: 'iteration < 10' }),
      node('complete', 'if', '每箱四件，是否完成', 1, 5, {
        condition: 'input.iteration * 4 >= SUM(nodes.gaps.results)',
      }),
      node('finish', 'break', '结束包装', 2, 5),
      node(
        'pack',
        'delay',
        '等待封箱',
        2,
        6,
        { ms: 5 },
        {
          bindings: {
            outputs: [{ name: 'count', type: 'number', value: '{{env.packed + 1}}', assign: 'packed' }],
          },
        },
      ),
      template('report', '生成补货摘要', 3, 4, {
        units: '{{SUM(nodes.gaps.results)}}',
        boxes: '{{env.packed}}',
        complete: '{{env.packed * 4 >= SUM(nodes.gaps.results)}}',
      }),
      end(4, 4),
    ],
    [
      edge('start', 'gaps'),
      edge('gaps', 'gap', 'loop'),
      back('gap', 'gaps'),
      edge('gaps', 'samples', 'done'),
      edge('samples', 'enough', 'loop'),
      edge('enough', 'skip', 'true'),
      edge('enough', 'pick', 'false'),
      back('skip', 'samples'),
      back('pick', 'samples'),
      edge('samples', 'boxes', 'done'),
      edge('boxes', 'complete', 'loop'),
      edge('complete', 'finish', 'true'),
      edge('complete', 'pack', 'false'),
      back('finish', 'boxes'),
      back('pack', 'boxes'),
      edge('boxes', 'report', 'done'),
      edge('report', 'end'),
    ],
    [{ name: 'packed', type: 'number', value: '0' }],
    'restock.json',
  )
  const run = await execute(flow)
  assert.deepEqual(values(run, 'gap'), [6, 0, 2])
  assert.deepEqual(values(run, 'pick'), [
    { sku: 'A', units: 6 },
    { sku: 'C', units: 2 },
  ])
  assert.deepEqual(
    values(run, 'skip').map((o) => o.value.index),
    [1],
  )
  assert.equal(values(run, 'pack').length, 2)
  assert.equal(values(run, 'finish').length, 1)
  assert.deepEqual(run.output, { units: 8, boxes: 2, complete: true })
  const capped = await execute(flow, [{ sku: 'Z', stock: 1, target: 45 }])
  assert.deepEqual(capped.output, { units: 44, boxes: 10, complete: false })
  assert.equal(values(capped, 'finish').length, 0)
  const empty = await execute(flow, [])
  assert.deepEqual(empty.output, { units: 0, boxes: 0, complete: true })
}

async function waitUntil(id, nodeId) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const run = storage.getRun(id)
    if (run.state === 'WAITING' && result(run, nodeId)?.state === 'WAITING') return
    assert(!['FAILED', 'CANCELLED', 'SUCCESS'].includes(run.state), run.error ?? run.state)
    await sleep(10)
  }
  assert.fail('Timed out awaiting ' + nodeId)
}

async function approval() {
  const flow = save(
    '到货信号与质检审批',
    '运行后在执行详情发送收货信号，例如 {"dock":"A3"}。再通过或驳回质检申请，查看不同处理结果。',
    { shipment: 'HZ-507', units: 15 },
    [
      start,
      node('arrival', 'wait', '等待货物到仓', 1, 0, { key: 'dock' }),
      node('review', 'human-approval', '确认质检结果', 2, 0, { message: '是否允许这批货物入库？' }),
      template('accept', '签收入库', 3, -0.6, '签收'),
      template('deny', '退回复检', 3, 0.6, '复检'),
      template('receipt', '生成收货凭单', 4, 0, {
        shipment: '{{start.shipment}}',
        dock: '{{arrival.signal.dock || "未指定"}}',
        action: '{{input}}',
        note: '{{review.approval.comment}}',
      }),
      end(5, 0),
    ],
    [
      ...chain('start', 'arrival', 'review'),
      edge('review', 'accept', 'approved'),
      edge('review', 'deny', 'rejected'),
      edge('accept', 'receipt'),
      ...chain('deny', 'receipt', 'end'),
    ],
    [],
    'approval.json',
  )
  for (const approved of [true, false]) {
    const { id } = engine.startRun(flow.id, flow.definition.exampleInput)
    await waitUntil(id, 'arrival')
    await assert.rejects(engine.signal(id, 'wrong-key'), { code: 'NODE_NOT_WAITING' })
    const signalled = engine.signal(id, 'dock', { dock: 'A3' })
    await waitUntil(id, 'review')
    const comment = approved ? '件数一致' : '外箱损坏'
    const [run, resumed] = await Promise.all([engine.approve(id, 'review', approved, comment), signalled])
    assert.equal(run.id, resumed.id)
    verify(flow, run)
    assert.equal(result(run, approved ? 'deny' : 'accept').state, 'SKIPPED')
    assert.deepEqual(run.output, {
      shipment: 'HZ-507',
      dock: 'A3',
      action: approved ? '签收' : '复检',
      note: comment,
    })
    await assert.rejects(engine.approve(id, 'review', approved), { code: 'APPROVAL_NOT_WAITING' })
  }
}

async function fileAndDatabase() {
  const path = 'shipment.db'
  const child = save(
    '索引命中记录入库',
    '将文档命中写入工作区 SQLite 后按单号回读。',
    null,
    [
      start,
      node('create', 'sqlite', '初始化索引', 1, 0, {
        path,
        write: true,
        query: 'CREATE TABLE hits (shipment TEXT PRIMARY KEY, doc TEXT, score INTEGER, urgent INTEGER)',
      }),
      node('insert', 'sqlite', '写入命中记录', 2, 0, {
        path,
        write: true,
        query: 'INSERT INTO hits VALUES (?, ?, ?, ?)',
        parameters: ['{{start.shipment}}', '{{start.doc}}', '{{start.score}}', '{{start.urgent}}'],
      }),
      node('select', 'sqlite', '回读该批次', 3, 0, {
        path,
        query: 'SELECT * FROM hits WHERE shipment = ?',
        parameters: ['{{run.shipment}}'],
      }),
      end(4, 0),
    ],
    chain('start', 'create', 'insert', 'select', 'end'),
  )

  const file = 'docs/dispatch.json'
  const docs = [
    { id: 'returns', text: '退仓需要核对批次' },
    { id: 'pack', text: '冷藏 包装完成后贴上温度标签，冷藏 交接单需签字' },
    { id: 'dock', text: '冷藏 到仓登记' },
  ]
  const parent = save(
    '冷链资料入库与交接检索',
    '写入、读回并解析资料，检索交接规范，调用子流程提交和回读命中记录。',
    { shipment: "SH-A'01", documents: docs, query: '冷藏 交接' },
    [
      start,
      node(
        'write',
        'file-write',
        '保存知识条目',
        1,
        0,
        { path: file },
        {
          bindings: { inputs: [{ name: '$', type: 'array', value: '{{input.documents}}', required: true }] },
        },
      ),
      node('read', 'file-read', '读取文件', 2, 0, { path: file }),
      node('parse', 'json', '解析知识条目', 3, 0, { operation: 'parse' }),
      node('search', 'knowledge-search', '检索交接规范', 4, 0, { path: file, query: '{{run.query}}', limit: 2 }),
      node('project', 'data-transform', '构建检索记录', 0, 2, {
        operations: [
          { type: 'expression', expression: 'value.results[0]' },
          { type: 'pick', fields: ['id', 'score'] },
          { type: 'set', field: 'shipment', value: '{{start.shipment}}' },
          { type: 'set', field: 'urgent', value: '{{input.results[0].score > 1}}' },
        ],
      }),
      node('index', 'subworkflow', '登记检索结果', 1, 2, {
        workflowId: child.id,
        input: {
          shipment: '{{input.shipment}}',
          doc: '{{input.id}}',
          score: '{{input.score}}',
          urgent: '{{input.urgent}}',
        },
        output: '{{subworkflow[0]}}',
      }),
      node('receipt', 'json', '生成电子回执', 2, 2, { operation: 'stringify' }),
      end(3, 2),
    ],
    chain('start', 'write', 'read', 'parse', 'search', 'project', 'index', 'receipt', 'end'),
  )
  const run = await execute(parent)
  const children = storage.listRuns().filter((r) => r.parentRunId === run.id)
  assert.equal(children.length, 1)
  verify(child, children[0])
  const source = await readFile(join(directory, file), 'utf8')
  assert.equal(result(run, 'write').output.bytes, Buffer.byteLength(source))
  assert.deepEqual(JSON.parse(source), docs)
  assert.deepEqual(result(run, 'parse').output, docs)
  assert.deepEqual(
    result(run, 'search').output.results.map((r) => r.id),
    ['pack', 'dock'],
  )
  const hit = { shipment: "SH-A'01", doc: 'pack', score: 1.5, urgent: 1 }
  assert.deepEqual(JSON.parse(run.output), hit)
  const db = new DatabaseSync(join(directory, path), { readOnly: true })
  try {
    assert.deepEqual({ ...db.prepare('SELECT * FROM hits').get() }, hit)
  } finally {
    db.close()
  }
}

async function recovery() {
  const flow = save(
    '回执校验与异常分流',
    '预设有效回执。可删除右花括号模拟损坏，查看两次尝试后的错误分支。',
    '{"shipment":"SH-91","signed":true}',
    [
      start,
      node(
        'parse',
        'json',
        '核验回执格式',
        1,
        0,
        { operation: 'parse' },
        {
          retry: { maxAttempts: 2, delayMs: 5, backoff: 'fixed' },
          onError: 'error-branch',
        },
      ),
      template('ok', '确认签收记录', 2, -0.6, { shipment: '{{input.shipment}}', signed: '{{input.signed}}' }),
      node('handle', 'error-handler', '接收解析错误', 2, 0.6),
      template('quarantine', '标记待修复', 3, 0.6, { action: '人工复核', code: '{{input.error.code}}' }),
      end(4, 0),
    ],
    [
      ...chain('start', 'parse', 'ok', 'end'),
      edge('parse', 'handle', 'error'),
      ...chain('handle', 'quarantine', 'end'),
    ],
    [],
    'recovery.json',
  )
  const clean = await execute(flow)
  assert.deepEqual(clean.output, { shipment: 'SH-91', signed: true })
  assert.equal(result(clean, 'handle').state, 'SKIPPED')
  const recovered = await execute(flow, flow.definition.exampleInput.slice(0, -1), { parse: 'INVALID_JSON' })
  assert.equal(result(recovered, 'ok').state, 'SKIPPED')
  assert.equal(result(recovered, 'parse').attempt, 2)
  assert.deepEqual(recovered.output, { action: '人工复核', code: 'INVALID_JSON' })
}

async function transport() {
  // Use the existing real HTTP integration harness. Its test-only exception is scoped
  // to the ephemeral listeners. The production registry below must still block loopback.
  const report = join(directory, 'http.json')
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url)),
      'run',
      'test/http-integration.test.ts',
      '--maxWorkers=1',
      '-t',
      'calculates shipping fees',
      '--reporter=json',
      '--outputFile=' + report,
    ],
    { cwd: new URL('../packages/core/', import.meta.url), timeout: 90000 },
  )
  const summary = JSON.parse(await readFile(report, 'utf8'))
  assert.equal(summary.numPassedTests, 1)
  assert.equal(summary.numFailedTests, 0)
  successes.set('http', summary.numPassedTests)
  const flow = save(
    '拦截本机网络访问',
    '验证生产默认策略仍拦截本机请求。',
    null,
    [
      start,
      node('request', 'http', '请求回环地址', 1, 0, { url: 'http://127.0.0.1:1/' }, { onError: 'error-branch' }),
      node('handle', 'error-handler', '识别拦截原因', 2, 0),
      end(3, 0),
    ],
    [edge('start', 'request'), edge('request', 'handle', 'error'), edge('handle', 'end')],
  )
  const blocked = await execute(flow, null, { request: 'SSRF_BLOCKED' })
  assert.equal(blocked.output.handled, true)
  assert.equal(blocked.output.error.code, 'SSRF_BLOCKED')
  return summary.testResults.flatMap((test) =>
    test.assertionResults.filter((a) => a.status === 'passed').map((a) => a.fullName),
  )
}

try {
  await consolidate()
  await restock()
  await approval()
  await fileAndDatabase()
  await recovery()
  const httpIntegration = await transport()
  const expected = engine.registry
    .list()
    .filter(
      ({ type }) =>
        !type.startsWith('browser') &&
        !type.startsWith('code-') &&
        !['agent', 'ai-decision', 'model', 'skill'].includes(type) &&
        (!type.endsWith('-trigger') || type === 'manual-trigger'),
    )
    .map(({ type }) => type)
    .sort()
  assert.deepEqual([...successes.keys()].sort(), expected)
  await mkdir(destination, { recursive: true })
  const write = (name, value) => writeFile(new URL(name, destination), JSON.stringify(value, null, 2) + '\n')
  for (const [name, definition] of examples) await write(name, definition)
  const successfulNodes = Object.fromEntries([...successes].sort(([a], [b]) => a.localeCompare(b)))
  await write('../matrix-report.json', { successfulNodes, runs, httpIntegration })
  console.log({ successfulNodes, runs: runs.length, httpIntegration, examples: [...examples.keys()] })
} finally {
  engine.dispose()
  storage.close()
  await rm(directory, { recursive: true, force: true })
}
