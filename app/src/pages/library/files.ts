import { toast } from 'sonner'
import { downloadText, post, readTextFile } from '@/lib/api'
import type { WorkflowDefinition } from '@/lib/types'
import { parseDefinition } from '../workbench/graph'

export function label(path: string) {
  return path.replace(/^general(?=\/|$)/, '通用')
}

type Archive = {
  format: 'dsh-workflows/1'
  folders: string[]
  workflows: { definition: WorkflowDefinition }[]
  scripts: unknown[]
  credentials: string[]
  roots: string[]
}
type FileData = WorkflowDefinition | Archive
export type ImportData = { files: FileData[]; names: string[] }
export async function readUploads(files: File[]): Promise<ImportData> {
  if (files.reduce((n, f) => n + f.size, 0) > 32 * 1024 * 1024)
    throw Error('请分批导入，单次文件合计不超过 32 MB。')
  const parsed = await Promise.all(
    files.map(async (file) => {
      const text = await readTextFile(file)
      try {
        const data = JSON.parse(text)
        if (data?.format === 'dsh-workflows/1') {
          if (
            !Array.isArray(data.workflows) ||
            !Array.isArray(data.scripts) ||
            !Array.isArray(data.folders) ||
            !data.folders.every((path: unknown) => typeof path === 'string') ||
            !Array.isArray(data.credentials) ||
            !data.credentials.every((key: unknown) => typeof key === 'string' && /^credential-\d+$/.test(key)) ||
            new Set(data.credentials).size !== data.credentials.length
          )
            throw Error()
          for (const workflow of data.workflows) parseDefinition(workflow.definition)
          return data as Archive
        }
        return parseDefinition(data)
      } catch {
        throw Error('「' + file.name + '」不是有效的工作流 JSON 或工作流包。')
      }
    }),
  )
  return { files: parsed, names: files.map((f) => f.name) }
}

export async function exportFiles(source: { workflowIds: string[] } | { folder: string }, name: string) {
  try {
    const pack = await post<Archive>('/library/export', source)
    const filename = (name || '全部工作流').replace(/[\\/:*?"<>|]/g, '-') + '.workflows.json'
    const content = JSON.stringify(pack)
    if (new Blob([content]).size > 32 * 1024 * 1024 - 2048) {
      throw Error('当前包超出 32 MB 的导入上限，请分批导出。')
    }
    downloadText(filename, content)
    toast.success('已导出 ' + pack.workflows.length + ' 个工作流和 ' + pack.scripts.length + ' 段脚本', {
      description: '包含关联子工作流和脚本。凭据仅保留别名，分享前请检查源码和业务数据。',
    })
  } catch (error) {
    toast.error('导出失败 · ' + (error as Error).message)
  }
}
