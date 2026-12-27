import { mkdir, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { workflowDefinitionSchema } from '../packages/shared/dist/index.js'

const schema = z.toJSONSchema(workflowDefinitionSchema, {
  target: 'draft-2020-12',
  io: 'input',
})

schema.$id = 'https://dsh-workflow-studio.local/schemas/workflow-v1.schema.json'
schema.title = 'DSH Workflow Studio Workflow Definition'
schema.description = 'Structured, deterministic workflow definition exchanged by the designer, runtime and AI copilot.'

await mkdir(new URL('../schemas/', import.meta.url), { recursive: true })
await writeFile(
  new URL('../schemas/workflow-v1.schema.json', import.meta.url),
  `${JSON.stringify(schema, null, 2)}\n`,
  'utf8',
)
console.log('Generated schemas/workflow-v1.schema.json')
