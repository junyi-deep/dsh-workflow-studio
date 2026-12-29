import type { Registry, Storage } from '@dsh-workflow/core'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { StudioError, unavailable } from './errors.js'
import { exportCollection, importCollection, importSchema } from './library-transfer.js'
import type { StudioServices } from './types.js'
import { parseInput } from './validation.js'
import { folderPath, ancestors, saveFolders } from './folder-paths.js'

const workflowIds = z.array(z.string().uuid()).min(1)
const editSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('create'), path: folderPath }),
  z.strictObject({ action: z.literal('remove'), path: folderPath }),
  z.strictObject({ action: z.literal('rename'), path: folderPath, target: folderPath }),
  z.strictObject({ action: z.literal('move'), workflowIds, path: folderPath }),
])
const exportSchema = z.union([
  z.strictObject({ workflowIds }),
  z.strictObject({ folder: z.union([folderPath, z.literal('')]) }),
])
function under(path: string, parent: string) {
  return !parent || path === parent || path.startsWith(parent + '/')
}

function inventory(storage: Storage) {
  // Categories predate explicit folders. Hydrate implicit parents as well as
  // empty folders, without loading every workflow graph.
  const records = storage.db
    .prepare("SELECT id, json_extract(definition_json,'$.category') AS path FROM workflows")
    .all()
  const folders = new Map<string, number>()
  const include = (path: string, count: number) => {
    for (const name of ancestors(path)) folders.set(name, (folders.get(name) ?? 0) + count)
  }
  include('general', 0)
  for (const row of storage.db.prepare('SELECT path FROM workflow_folders').all()) include(String(row.path), 0)
  const entries = records.map((row) => {
    const path = String(row.path || 'general')
    include(path, 1)
    return { id: String(row.id), path }
  })
  return { entries, folders }
}

function edit(storage: Storage, op: z.infer<typeof editSchema>) {
  const { entries, folders } = inventory(storage)
  const { path } = op
  function conflict(message: string): never {
    throw new StudioError(409, 'FOLDER_CONFLICT', message)
  }
  if (op.action === 'create') {
    if (folders.has(path)) conflict('目录已存在，请换一个名称。')
    saveFolders(storage, [path])
    return { path }
  }
  if (!folders.has(path)) conflict('找不到目录，请刷新后重试。')
  // Folder membership is library metadata like favorite. Do not change an
  // execution snapshot, disarm schedules or generate new workflow versions.
  const assign = storage.db.prepare(
    "UPDATE workflows SET definition_json=json_set(definition_json,'$.category',?) WHERE id=?",
  )
  if (op.action === 'move') {
    const ids = new Set(op.workflowIds)
    const matching = entries.filter((entry) => ids.has(entry.id))
    if (matching.length !== ids.size) conflict('已选工作流发生变化，请重新选择。')
    saveFolders(storage, [path, ...matching.map((e) => e.path).filter((p) => folderPath.safeParse(p).success)])
    for (const { id } of matching) assign.run(path, id)
    return { path }
  }
  if (path === 'general') conflict('通用目录不能改名或删除。')
  const tree = [...folders.keys()].filter((p) => under(p, path))
  if (op.action === 'remove' && (tree.length > 1 || folders.get(path)))
    conflict('请先移出工作流和子目录，再删除空目录。')
  const remove = storage.db.prepare('DELETE FROM workflow_folders WHERE path=?')
  if (op.action === 'remove') {
    remove.run(path)
    return { path: '' }
  }
  const { target } = op
  if (folders.has(target)) conflict('目标目录已存在，请换一个名称。')
  if (under(target, path)) conflict('不能把目录移入自身。')
  const rebase = (p: string) => target + p.slice(path.length)
  saveFolders(storage, tree.map(rebase))
  for (const item of tree) remove.run(item)
  for (const item of entries) if (under(item.path, path)) assign.run(rebase(item.path), item.id)
  return { path: target }
}

export function createLibrary(storage: Storage, registry: Registry) {
  return {
    folders() {
      const { folders } = inventory(storage)
      return [...folders]
        .map(([path, count]) => ({ path, count }))
        .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'))
    },
    edit: (input: z.infer<typeof editSchema>) => storage.transaction(() => edit(storage, input)),
    export: (input: z.infer<typeof exportSchema>) =>
      storage.transaction(() => {
        if ('workflowIds' in input) return exportCollection(storage, input.workflowIds, [])
        const { entries, folders } = inventory(storage)
        if (input.folder && !folders.has(input.folder))
          throw new StudioError(404, 'FOLDER_NOT_FOUND', '未找到该目录。')
        const ids = entries.filter((e) => under(e.path, input.folder)).map((e) => e.id)
        return exportCollection(
          storage,
          ids,
          [...folders.keys()].filter((path) => under(path, input.folder)),
        )
      }),
    import: (input: z.infer<typeof importSchema>) =>
      storage.transaction(() => importCollection(storage, registry, input)),
  }
}

export type Library = ReturnType<typeof createLibrary>
export function registerLibraryRoutes(
  app: FastifyInstance,
  services: StudioServices,
  bodyLimit = 32 * 1024 * 1024,
) {
  const current = () => {
    if (!services.library) throw unavailable('Workflow library')
    return services.library
  }
  app.get('/api/library/folders', async () => current().folders())
  app.post('/api/library/folders', async (req) => current().edit(parseInput(editSchema, req.body)))
  app.post('/api/library/export', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    return current().export(parseInput(exportSchema, req.body))
  })
  app.post('/api/library/import', { bodyLimit }, async (req, reply) => {
    const output = current().import(parseInput(importSchema, req.body))
    return reply.code(201).send(output)
  })
}
