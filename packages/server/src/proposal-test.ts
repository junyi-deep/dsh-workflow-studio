import { Storage, WorkflowEngine, createDefaultRegistry } from '@dsh-workflow/core'
import type { WorkflowDefinition } from '@dsh-workflow/shared'
import { forModel } from './copilot-context.js'

// Trial runs never see the live store, a host adapter, credentials or browser.
// Adding a new node kind must not implicitly authorize it for automatic tests.
const local = new Set([
  'manual-trigger',
  'end',
  'template',
  'filter',
  'map',
  'if',
  'switch',
  'merge',
  'join',
  'parallel',
  'transform',
  'csv',
  'json',
  'delay',
  'set-variable',
  'condition',
])
export async function testProposal(definition: WorkflowDefinition) {
  const blocked = definition.nodes.find(
    (n) => !local.has(n.type) || (n.type === 'delay' && !(typeof n.config.ms === 'number' && n.config.ms <= 2000)),
  )
  if (blocked || definition.nodes.length > 80 || JSON.stringify(definition).length > 100000) {
    return {
      status: 'skipped',
      message: blocked ? '仅校验 · ' + blocked.name + ' 需要手动运行' : '仅校验 · 超出自动试跑规模',
    }
  }
  const storage = new Storage(':memory:')
  try {
    const engine = new WorkflowEngine(storage, createDefaultRegistry())
    const saved = engine.saveWorkflow({
      ...definition,
      settings: { ...definition.settings, maxExecutionMs: 5000, maxLoopIterations: 20 },
    })
    const run = await engine.runWorkflow(saved.id, definition.exampleInput ?? null)
    const failed = run.nodes.find((n) => n.state === 'FAILED')
    if (run.state !== 'SUCCESS') {
      return forModel({
        status: 'failed',
        message: (
          '试跑失败 · ' +
          (failed?.nodeId ?? '流程') +
          ' · ' +
          (failed?.error ?? run.error ?? run.state)
        ).slice(0, 600),
      })
    }
    return {
      status: 'success',
      message: '隔离试跑通过 · ' + run.nodes.filter((n) => n.state === 'SUCCESS').length + ' 个节点成功',
      output: JSON.stringify(forModel(run.output ?? null)).slice(0, 800),
    }
  } finally {
    storage.close()
  }
}
