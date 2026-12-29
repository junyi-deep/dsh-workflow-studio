import type { Storage } from '@dsh-workflow/core'
import { z } from 'zod'
import { StudioError } from './errors.js'

export const folderPath = z
  .string()
  .min(1)
  .max(60)
  .refine((path) =>
    path
      .split('/')
      .every(
        (part) =>
          Boolean(part) &&
          part === part.trim() &&
          part !== '.' &&
          part !== '..' &&
          !/[\u0000-\u001f\\]/.test(part),
      ),
  )
export function saveFolders(storage: Storage, paths: Iterable<string>) {
  const insert = storage.db.prepare('INSERT OR IGNORE INTO workflow_folders(path) VALUES (?)')
  for (const path of paths) {
    if (!folderPath.safeParse(path).success)
      throw new StudioError(400, 'INVALID_FOLDER', '目录路径不能超过 60 个字符，各级名称不能为空或包含反斜杠。')
    for (const part of ancestors(path)) insert.run(part)
  }
}

export function ancestors(path: string) {
  const result = []
  let cursor = path
  while (cursor) {
    result.push(cursor)
    const index = cursor.lastIndexOf('/')
    if (index < 0) break
    cursor = cursor.slice(0, index)
  }
  return result
}
