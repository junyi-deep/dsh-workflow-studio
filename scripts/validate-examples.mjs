import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDefaultRegistry, validateWorkflow } from '../packages/core/dist/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const directory = path.join(root, 'examples')
const registry = createDefaultRegistry({ dataDirectory: path.join(root, '.data', 'validation') })
const files = (await readdir(directory)).filter((file) => file.endsWith('.json')).sort()
if (files.length < 5) throw new Error(`Expected at least 5 example workflows, found ${files.length}`)

let failed = 0
for (const file of files) {
  try {
    const definition = JSON.parse(await readFile(path.join(directory, file), 'utf8'))
    const result = validateWorkflow(definition, registry)
    for (const warning of result.warnings) console.warn(`[warn] ${file}: ${warning.message}`)
    if (!result.valid) {
      failed += 1
      for (const error of result.errors) console.error(`[error] ${file}: ${error.message}`)
      continue
    }
    console.log(`[ok] ${file}: ${definition.nodes.length} nodes, ${definition.edges.length} edges`)
  } catch (error) {
    failed += 1
    console.error(`[error] ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
if (failed) throw new Error(`${failed} example workflow(s) failed validation`)
console.log(`Validated ${files.length} example workflows.`)
