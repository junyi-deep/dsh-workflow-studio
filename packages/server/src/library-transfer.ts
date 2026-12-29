import { randomUUID } from 'node:crypto'
import {
  normalizeNodeType,
  recordingToBrowserCommands,
  type BrowserRecording,
  type Registry,
  type Storage,
} from '@dsh-workflow/core'
import { workflowDefinitionSchema, type WorkflowDefinition } from '@dsh-workflow/shared'
import { z } from 'zod'
import { StudioError } from './errors.js'
import { folderPath, saveFolders } from './folder-paths.js'
import { checkForSave } from './preflight.js'
import { browserGenerateSchema } from './schemas.js'
import { cleanRecording, cleanWorkflow } from './skill-data.js'

const key = z.string().min(1).max(80)
const version = z.number().int().positive()
const bundle = z.strictObject({
  format: z.literal('dsh-workflows/1'),
  folders: z.array(folderPath),
  roots: z.array(key),
  workflows: z.array(z.strictObject({ id: key, version, definition: workflowDefinitionSchema })),
  scripts: z.array(
    z.strictObject({ id: key, version, recording: browserGenerateSchema.shape.recording.unwrap() }),
  ),
  credentials: z.array(z.string().regex(/^credential-\d+$/)),
})

export const importSchema = z.object({
  files: z.array(z.union([bundle, workflowDefinitionSchema])).min(1),
  target: folderPath.optional(),
  bindings: z.record(z.string(), z.string().uuid()).default({}),
})

function invalid(message: string): never {
  throw new StudioError(400, 'INVALID_WORKFLOW_PACKAGE', message)
}
function unique(values: string[]) {
  const result = new Set(values)
  if (result.size !== values.length) invalid('文件中有重复标识，请重新导出工作流包。')
  return result
}

// Use package-local IDs instead of exposing local IDs. Breadth-first traversal
// includes dependencies outside the selected folder, including shared children.
export function exportCollection(storage: Storage, ids: string[], folderNames: string[]) {
  const aliases = new Map<string, string>()
  const workflowIds = new Map<string, string>()
  const scripts = new Map<string, { id: string; version: number; recording: BrowserRecording }>()
  const workflows: { id: string; version: number; definition: WorkflowDefinition }[] = []
  const folders = new Set(folderNames)
  const enqueue = (id: unknown) => {
    if (typeof id !== 'string' || !id) invalid('未指定子工作流，无法导出。')
    if (!workflowIds.has(id)) workflowIds.set(id, 'workflow-' + (workflowIds.size + 1))
    return workflowIds.get(id)!
  }
  const roots = [...new Set(ids.map(enqueue))]
  for (const [id, alias] of workflowIds) {
    const source = storage.getWorkflow(id)
    if (!source) invalid('找不到所选工作流或关联的子工作流，请刷新后重新选择。')
    const definition = cleanWorkflow(source.definition, aliases)
    definition.category ||= 'general'
    if (!folderPath.safeParse(definition.category).success)
      invalid('请先修正「' + definition.name + '」的目录路径。')
    folders.add(definition.category)
    for (const { type, config } of definition.nodes) {
      const kind = normalizeNodeType(type)
      if (kind === 'subworkflow') config.workflowId = enqueue(config.workflowId)
      if (kind === 'browser-script') {
        const { scriptId, scriptVersion } = config
        if (
          typeof scriptId !== 'string' ||
          typeof scriptVersion !== 'number' ||
          !Number.isSafeInteger(scriptVersion)
        )
          invalid('请先确认「' + definition.name + '」的浏览器脚本和版本。')
        const pin = JSON.stringify([scriptId, scriptVersion])
        if (!scripts.has(pin)) {
          const stored = storage.getBrowserScript(scriptId, scriptVersion)
          if (!stored) invalid('找不到「' + definition.name + '」所引用的浏览器脚本版本。')
          scripts.set(pin, {
            id: 'script-' + (scripts.size + 1),
            version: stored.version,
            recording: cleanRecording(stored.recording),
          })
        }
        config.scriptId = scripts.get(pin)!.id
      }
    }
    workflows.push({ id: alias, version: source.version, definition })
  }
  return {
    format: 'dsh-workflows/1',
    roots,
    folders: [...folders],
    workflows,
    scripts: [...scripts.values()],
    credentials: [...aliases.values()],
  }
}

export function importCollection(storage: Storage, registry: Registry, input: z.infer<typeof importSchema>) {
  const pending: { id: string; definition: WorkflowDefinition }[] = []
  const folders = new Set<string>()
  let scriptCount = 0
  for (const [index, file] of input.files.entries()) {
    const pack = 'format' in file ? file : undefined
    const entries = 'format' in file ? file.workflows : [{ id: 'plain', definition: file }]
    const ids = new Map([...unique(entries.map((w) => w.id))].map((id) => [id, randomUUID()]))
    const scripts = new Map<string, { id: string; version: number }>()
    const aliases = unique(pack?.credentials ?? [])
    for (const id of pack?.roots ?? []) if (!ids.has(id)) invalid('文件中缺少入口工作流。')
    function rebind(item: unknown) {
      if (!item || typeof item !== 'object' || !('credentialId' in item) || !item.credentialId) return
      const alias = String(item.credentialId)
      if (!pack) invalid('独立文件含凭据引用，请改用包含依赖的工作流包。')
      const selected = input.bindings[index + ':' + alias]
      const local = selected && aliases.has(alias) ? storage.getCredential(selected) : null
      if (!local) invalid('请为第 ' + (index + 1) + ' 个文件的凭据别名重新选择本机凭据。')
      if (
        'credentialField' in item &&
        item.credentialField &&
        !local.fields.includes(String(item.credentialField))
      )
        invalid('选中的凭据缺少所需字段，请重新选择。')
      item.credentialId = local.id
    }
    for (const source of pack?.scripts ?? []) {
      if (scripts.has(source.id)) invalid('工作流包中存在重复的脚本标识。')
      // Recompile recorded actions, never accept executable commands or paths.
      const recording = cleanRecording(source.recording as BrowserRecording)
      const commands = recordingToBrowserCommands(recording)
      if (
        recording.initialUrl &&
        !(commands[0]?.operation === 'navigate' && commands[0]?.url === recording.initialUrl)
      ) {
        commands.unshift({ operation: 'navigate', url: recording.initialUrl })
      }
      const saved = storage.saveBrowserScript(recording, commands)
      scripts.set(source.id, { id: saved.id, version: source.version })
      scriptCount++
    }
    const destination = (path: string) => (input.target ? (pack ? input.target + '/' + path : input.target) : path)
    for (const path of pack?.folders ?? []) folders.add(destination(path))
    for (const { id, definition } of entries) {
      definition.category = destination(definition.category || 'general')
      folders.add(definition.category)
      delete definition.settings.workspaceId
      delete definition.settings.sessionId
      for (const { type, config } of definition.nodes) {
        const kind = normalizeNodeType(type)
        if (kind === 'agent' || kind === 'skill') delete config.parentId
        if (kind === 'subworkflow') {
          const child = ids.get(String(config.workflowId))
          if (!child || !pack) invalid('缺少子工作流，请从原工作台导出包含依赖的工作流包。')
          config.workflowId = child
        }
        if (kind === 'browser-script') {
          const script = scripts.get(String(config.scriptId))
          if (!script || script.version !== config.scriptVersion)
            invalid('缺少匹配的浏览器脚本版本，请重新导出工作流包。')
          config.scriptId = script.id
          config.scriptVersion = 1
        }
        rebind(config)
        if (config.bindings && typeof config.bindings === 'object') {
          for (const value of Object.values(config.bindings)) rebind(value)
        }
      }
      pending.push({ id: ids.get(id)!, definition })
    }
  }
  if (!pending.length && !folders.size) invalid('未找到可以导入的工作流或目录。')
  saveFolders(storage, folders)
  // Validate only after resolving every edge in the batch. Until commit the
  // new inactive copies are invisible; one invalid reference rolls back all.
  for (const entry of pending) storage.createWorkflow(entry.definition, entry.id)
  for (const entry of pending) checkForSave(entry.definition, registry, storage)
  return { workflowIds: pending.map((w) => w.id), scriptCount, folderCount: folders.size }
}
