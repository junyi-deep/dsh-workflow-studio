import { ChoiceSelect } from '@/components/choice-select'
import { useMemo, useState } from 'react'
import { GitBranch, Save } from 'lucide-react'
import { useApiData } from '@/hooks/use-api'
import { api, post } from '@/lib/api'
import type { Credential, WorkflowRecord } from '@/lib/types'
import { insertScript, positions, type BrowserScript, type ScriptBindings } from '@/lib/recording'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogHeader,
  DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'

export function RecordingInsert({
  data,
  close,
  saved,
}: {
  data: BrowserScript
  close: () => void
  saved: (record: WorkflowRecord) => void
}) {
  const workflows = useApiData<WorkflowRecord[]>(() => api('/workflows'))
  const credentials = useApiData<Credential[]>(() => api('/credentials'))
  const [id, setId] = useState('')
  const [edge, setEdge] = useState('')
  const [bindings, setBindings] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const workflow = workflows.data?.find((w) => w.id === id)
  const locations = useMemo(() => (workflow ? positions(workflow.definition) : []), [workflow])
  const location = locations.find((item) => item.key === edge) ?? locations[0]
  const sensitive = data.commands.filter((command) => command.options?.replaySensitive)
  const unbound = sensitive.some((c) => !bindings[c.options!.recorderStepId!])
  async function save() {
    if (!workflow || !location || unbound) return
    setBusy(true)
    setError('')
    try {
      const fields: ScriptBindings = {}
      for (const command of sensitive) {
        const step = command.options!.recorderStepId!
        const [credentialId, credentialField] = JSON.parse(bindings[step])
        fields[step] = { credentialId, credentialField }
      }
      const definition = insertScript(workflow.definition, data, fields, location.key)
      const checked = await post<{ valid: boolean; errors: { message: string }[] }>('/workflows/validate', {
        definition,
      })
      if (!checked.valid) throw new Error(checked.errors.map((issue) => issue.message).join('，'))
      saved(
        await post<WorkflowRecord>('/workflows/' + id, { definition, expectedVersion: workflow.version }, 'PATCH'),
      )
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>插入浏览器脚本</DialogTitle>
          <DialogDescription>
            将「{data.name}」v{data.version} 作为单个脚本节点插入。保留其他分支和原工作流版本。
          </DialogDescription>
        </DialogHeader>
        <label className="field">
          目标工作流
          <ChoiceSelect
            className="recorder-select"
            aria-label="录制目标工作流"
            data-tip="选择已有工作流"
            disabled={busy}
            value={id}
            onValueChange={(nextValue) => {
              setId(nextValue)
              setEdge('')
              setError('')
            }}
          >
            <option value="">
              {workflows.loading ? '正在加载…' : workflows.data?.length ? '选择工作流' : '没有可选工作流'}
            </option>
            {workflows.data?.map((w) => (
              <option value={w.id} key={w.id}>
                {w.definition.name} · v{w.version}
              </option>
            ))}
          </ChoiceSelect>
        </label>
        {workflow && (
          <label className="field">
            插入位置
            <ChoiceSelect
              className="recorder-select"
              aria-label="插入位置"
              data-tip="只拆分所选连线，保留端口和条件"
              disabled={busy}
              value={location?.key ?? ''}
              onValueChange={(nextValue) => {
                setEdge(nextValue)
                setError('')
              }}
            >
              {!locations.length && <option value="">未找到可用连线</option>}
              {locations.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.title}
                </option>
              ))}
            </ChoiceSelect>
          </label>
        )}
        {sensitive.map((command) => {
          const key = command.options!.recorderStepId!
          return (
            <label className="field" key={key}>
              步骤 {data.commands.indexOf(command) + 1} · {command.locator?.value} 的凭据
              <ChoiceSelect
                className="recorder-select"
                required
                aria-label={'第 ' + (data.commands.indexOf(command) + 1) + ' 步凭据'}
                data-tip="引用凭据中的字段，工作流不会保存密码"
                value={bindings[key] ?? ''}
                onValueChange={(nextValue) => setBindings({ ...bindings, [key]: nextValue })}
              >
                <option value="">{credentials.data?.length ? '选择凭据字段' : '请先在凭据中心创建凭据'}</option>
                {credentials.data?.flatMap((item) =>
                  item.fields.map((field) => (
                    <option key={item.id + field} value={JSON.stringify([item.id, field])}>
                      {item.name} · {field}
                    </option>
                  )),
                )}
              </ChoiceSelect>
            </label>
          )
        })}
        {workflow && location && (
          <section aria-label="版本变更预览" className="rounded-xl border bg-muted p-4 text-sm">
            <div className="flex items-center gap-2 font-medium">
              <GitBranch aria-hidden className="size-4" />v{workflow.version} → v{workflow.version + 1} · 新增 1
              个浏览器脚本节点，共 {data.commands.length} 步
            </div>
            <p className="mt-2 break-words">{location.title}</p>
            {location.detail && <code className="break-all">保留条件 {location.detail}</code>}
            <ol className="my-3 max-h-36 list-decimal space-y-1 overflow-y-auto pl-5 font-mono text-xs">
              {data.commands.map((command, i) => (
                <li className="break-all" key={i}>
                  {command.operation} · {command.locator?.value ?? command.url}
                </li>
              ))}
            </ol>
            <p className="text-xs text-muted-foreground">
              保存后进入设计器。新版本默认关闭自动触发，请检查下游输入再运行。
            </p>
          </section>
        )}
        {(error || workflows.error || credentials.error) && (
          <p role="alert" className="text-sm text-destructive">
            {error || workflows.error?.message || credentials.error?.message}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            data-tip="校验连线并保存为新版本"
            disabled={!workflow || !location || busy || unbound}
            onClick={() => void save()}
          >
            <Save aria-hidden />
            {busy ? '正在校验并保存…' : '确认保存新版本'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
