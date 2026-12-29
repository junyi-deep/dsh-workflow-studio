import { useState } from 'react'
import { toast } from 'sonner'
import { Confirmation } from '@/components/collection'
import { ChoiceSelect } from '@/components/choice-select'
import { api, post } from '@/lib/api'
import { useApiData } from '@/hooks/use-api'
import type { Credential } from '@/lib/types'
import { label, type ImportData } from './files'
import { type FolderItem } from './Folders'

export function ImportDialog({
  source,
  folders,
  current,
  done,
  close,
}: {
  source: ImportData
  folders: FolderItem[]
  current: string
  done: (target: string) => void
  close: () => void
}) {
  const [target, setTarget] = useState(current)
  const [bindings, bind] = useState<Record<string, string>>({})
  const { files, names } = source
  const aliases = files.flatMap((f, i) =>
    'credentials' in f
      ? f.credentials.map((alias) => ({ id: i + ':' + alias, name: names[i] + ' · ' + alias }))
      : [],
  )
  const credentials = useApiData<Credential[]>(() => (aliases.length ? api('/credentials') : Promise.resolve([])))
  const graphs = files.flatMap((f) => ('workflows' in f ? f.workflows.map((w) => w.definition) : [f]))
  const scripts = files.reduce((n, f) => n + ('scripts' in f ? f.scripts.length : 0), 0)
  return (
    <Confirmation
      title="导入工作流"
      description={files.length + ' 个文件 · ' + graphs.length + ' 个工作流 · ' + scripts + ' 段浏览器脚本'}
      confirm="确认导入"
      close={close}
      disabled={aliases.some(({ id }) => !bindings[id])}
      act={async () => {
        const imported = await post<{ workflowIds: string[]; scriptCount: number; folderCount: number }>(
          '/library/import',
          { files, target: target || undefined, bindings },
        )
        done(target)
        toast.success(
          '已导入 ' +
            imported.workflowIds.length +
            ' 个工作流、' +
            imported.scriptCount +
            ' 段脚本和 ' +
            imported.folderCount +
            ' 个目录',
        )
      }}
    >
      <div className="import-files pretty-scroll">
        {files.map((file, i) => (
          <div key={i}>
            <strong>{names[i]}</strong>
            {'workflows' in file && !!file.folders.length && <p>{file.folders.map(label).join('、')}</p>}
            <p>{'workflows' in file ? file.workflows.map((w) => w.definition.name).join('、') : file.name}</p>
          </div>
        ))}
      </div>
      <label className="field">
        <span>导入位置</span>
        <ChoiceSelect aria-label="导入位置" value={target} onValueChange={setTarget}>
          <option value="">保留原目录结构</option>
          {folders.map((f) => (
            <option key={f.path} value={f.path}>
              {label(f.path)}
            </option>
          ))}
        </ChoiceSelect>
      </label>
      {target && files.some((f) => 'workflows' in f) && (
        <p className="muted text-xs">工作流包的原始目录结构将放在「{label(target)}」下。</p>
      )}
      {aliases.map(({ id, name }) => (
        <label key={id} className="field">
          <span className="break-all">{name}</span>
          <ChoiceSelect
            aria-label={'重新绑定 ' + name}
            value={bindings[id] ?? ''}
            onValueChange={(value) => bind({ ...bindings, [id]: value })}
          >
            <option value="">选择本机凭据</option>
            {credentials.data?.map((credential) => (
              <option key={credential.id} value={credential.id}>
                {credential.name} · {credential.fields.join('、')}
              </option>
            ))}
          </ChoiceSelect>
        </label>
      ))}
      {aliases.length > 0 && credentials.data?.length === 0 && (
        <p className="notice problem">请先在凭据页创建凭据，再重新导入。</p>
      )}
      {credentials.error && <p className="notice problem">{credentials.error.message}</p>}
      <p className="notice">
        将新建停用的副本，不会覆盖或执行现有流程。请核对代码、网址、工作区及已脱敏的配置。任一文件校验失败时，本次导入会整体撤销。
      </p>
    </Confirmation>
  )
}
