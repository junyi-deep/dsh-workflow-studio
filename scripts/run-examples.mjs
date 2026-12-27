import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Storage, WorkflowEngine, createDefaultRegistry } from '../packages/core/dist/index.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const files = readdirSync(resolve(root, 'examples')).filter((file) => file.endsWith('.json')).sort()
assert.ok(files.length >= 5, 'At least five examples are required')
let failed = 0
for (const file of files) {
  const definition = JSON.parse(readFileSync(resolve(root, 'examples', file), 'utf8'))
  const storage = new Storage(':memory:')
  const engine = new WorkflowEngine(storage, createDefaultRegistry())
  try {
    const workflow = engine.saveWorkflow(definition)
    const run = await engine.runWorkflow(workflow.id, definition.exampleInput ?? null)
    const nodes = run.nodes.map((node) => `${node.nodeId}:${node.state}:${node.iteration}`).join(', ')
    console.log(`${run.state === 'SUCCESS' ? 'PASS' : 'FAIL'} ${file}: ${run.state} [${nodes}]`)
    if (run.state !== 'SUCCESS') {
      failed += 1
      console.error(`  ${run.error ?? 'Unknown execution failure'}`)
    } else {
      console.log(`  output: ${JSON.stringify(run.output)?.slice(0, 400)}`)
    }
  } catch (error) {
    failed += 1
    console.error(`FAIL ${file}: ${error instanceof Error ? error.stack : error}`)
  } finally {
    storage.close()
  }
}
if (failed) process.exitCode = 1
