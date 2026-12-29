// Opt-in only. Executes the three local Docker sandbox runtimes and one billable Claude Code turn.
import { createDshModelAdapter, createDshCatalogServices } from '../dsh/adapters.js'
import { createClaudeBridge } from '../dsh/claude-bridge.js'
import { createDockerSandbox, WorkflowEngine, Storage } from '@dsh-workflow/core'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
const bridge = createClaudeBridge(undefined, {
  bridgeRoot: process.env.DSH_BRIDGE_ROOT || join(homedir(), '.dsh/profiles/tauri/node_modules/dsh-agent-bridge'),
})
const catalog = createDshCatalogServices({}, { bridge })
const entry = (await catalog.listModels()).find((x) => x.provider === 'dsh-agent-bridge')
assert(entry)
const id = randomUUID().slice(0, 8)
const storage = new Storage(':memory:')
const engine = new WorkflowEngine(storage, undefined, {
  adapters: { model: createDshModelAdapter({}, { bridge }), code: createDockerSandbox() },
})
const steps = [
  ['start', '开始', 'manual-trigger', {}],
  [
    'order',
    '解析订单',
    'code-javascript',
    { code: 'return {order: { id:input.id, units:input.items.reduce((n, item)=>n+item.units,0) }}' },
    {
      inputs: [
        { name: 'id', type: 'string', value: '{{input.orderId}}', required: true },
        { name: 'items', type: 'array', value: '{{input.lines}}' },
      ],
      outputs: [
        {
          name: 'order',
          type: 'object',
          fields: [
            { name: 'id', type: 'string' },
            { name: 'units', type: 'number', assign: '数量' },
          ],
        },
      ],
    },
  ],
  [
    'cost',
    '计算货款',
    'code-python',
    { code: 'return {"gross":input["n"] * input["price"]}' },
    {
      inputs: [
        { name: 'n', type: 'number', value: '{{input.order.units}}' },
        { name: 'price', type: 'number', value: '{{env.单价}}' },
      ],
    },
  ],
  [
    'pack',
    '生成发货单',
    'code-typescript',
    { code: 'const fee: number = input.gross >= 100 ? 0 : 8; return {total: input.gross+fee,fee}' },
    {
      outputs: [
        { name: 'total', type: 'number', assign: '应付金额' },
        { name: 'fee', type: 'number' },
      ],
    },
  ],
  [
    'review',
    'Claude Code 复核',
    'model',
    {
      provider: entry.provider,
      model: entry.id,
      outputFormat: 'json',
      systemPrompt: '你是{{env.仓库}}仓复核员。只输出一个 JSON 对象。不要使用工具。',
      userPrompt:
        '核对订单号 {{nodes.order.order.id}}，仓库 {{env.仓库}}，件数 {{env.数量}}，单价 {{env.单价}}，应付 {{env.应付金额}}。含运费的账单 {{input}}。仅返回 {"id":原订单号字符串,"warehouse":原仓库名字符串,"units":原件数数字,"amount":实际应付数字,"verified":件数乘单价加运费与应付相等的布尔值}，请用 JSON 原生类型。',
    },
    {
      outputs: [
        { name: 'id', type: 'string', required: true },
        { name: 'warehouse', type: 'string', required: true },
        { name: 'units', type: 'number', required: true },
        { name: 'amount', type: 'number', required: true },
        { name: 'verified', type: 'boolean', required: true },
      ],
    },
  ],
  [
    'decision',
    'AI 核对是否放行',
    'ai-decision',
    {
      provider: entry.provider,
      model: entry.id,
      rule: '仅当 verified 为 true、仓库为上海且金额等于件数乘以 13 时允许出库。',
      prompt:
        '只输出一个 JSON 对象，decision 必须是布尔值，reason 是中文字符串，confidence 是 0 到 1 的数字。不要使用任何工具。',
    },
  ],
  ['publish', '复核单', 'template', { template: { review: '{{nodes.review}}', release: '{{input.decision}}' } }],
  ['end', '结束', 'end', {}],
]
const def = {
  name: '出库复核 · 三种脚本与 Claude Code',
  category: '示例/仓库',
  description:
    '先在隔离的 Docker 沙箱执行三种脚本，然后显式使用 dsh-agent-bridge 的 Claude Code 复核。再次运行会消耗模型额度。',
  exampleInput: { orderId: id, lines: [{ units: 4 }, { units: 5 }] },
  settings: {
    variables: [
      { name: '仓库', type: 'string', value: '上海', required: true },
      { name: '单价', type: 'number', value: '13' },
      { name: '数量', type: 'number', value: '0' },
      { name: '应付金额', type: 'number', value: '0' },
    ],
  },
  nodes: steps.map(([id, name, type, config, bindings], i) => ({
    id,
    name,
    type,
    config,
    bindings,
    position: { x: (i % 3) * 290, y: Math.floor(i / 3) * 200 },
    timeoutMs: 120000,
  })),
  edges: steps.slice(1).map(([id], i) => ({ id: 'e' + i, source: steps[i][0], target: id })),
}
mkdirSync('.verification/fields', { recursive: true })
writeFileSync('.verification/fields/live-' + id + '.json', JSON.stringify(def, null, 2))
try {
  const workflow = engine.saveWorkflow(def)
  const run = await engine.runWorkflow(workflow.id, def.exampleInput)
  console.log(
    run.nodes.map((n) => [n.nodeId, n.state, n.error]),
    run.output,
  )
  assert.equal(run.state, 'SUCCESS', run.error)
  assert.equal(run.output.release, true)
  assert.deepEqual(run.output.review, { id, warehouse: '上海', units: 9, amount: 117, verified: true })
} finally {
  bridge.close()
  engine.dispose()
  storage.close()
}
