import { ChoiceSelect } from '@/components/choice-select'
import { Link, useLocation, useNavigate } from 'react-router'
import { ArrowUpCircle, ExternalLink, Video, RefreshCw, Braces } from 'lucide-react'
import { recordingInputPaths, safeName, type DataField } from '@dsh-workflow/shared'
import { HelpTip } from '@/components/context-help'
import { useApiData } from '@/hooks/use-api'
import { api } from '@/lib/api'
import { actions, type BrowserScript, type ScriptSummary, type ScriptBindings } from '@/lib/recording'
import type { Credential, WorkflowNode } from '@/lib/types'
import { Input } from '@/components/ui/input'
import { ActionButton } from '@/components/action-button'
import './script-node.css'

type Props = {
  node: WorkflowNode
  patch: (fields: Partial<WorkflowNode>) => void
  canLeave: boolean
  onEditInputs?: () => void
}

// Preserve mappings already written for this node. Only expand objects made
// of explicit child fields, never replace an existing dynamic input object.
function scriptFields(paths: string[], current: DataField[] = []) {
  const fields = structuredClone(current)
  if (fields.some((f) => f.name === '$')) return fields
  for (const path of paths) {
    const parts = path.split('.')
    let siblings = fields
    for (const [i, name] of parts.entries()) {
      if (!safeName(name) || name.length > 80) break
      const next = parts[i + 1]
      let field = siblings.find((f) => f.name === name)
      if (!field) {
        if (siblings.length >= 100) break
        const type = !next ? 'any' : /^\d+$/.test(next) ? 'array' : i >= 7 ? 'record' : 'object'
        field = {
          name,
          type,
          required: true,
          ...(type === 'object' ? { fields: [] } : { value: '{{input.' + parts.slice(0, i + 1).join('.') + '}}' }),
        }
        siblings.push(field)
      }
      if (field.type !== 'object' || field.value || !field.fields) break
      siblings = field.fields
    }
  }
  return fields
}

function ScriptParameters({
  script,
  node,
  patch,
  onEditInputs,
}: Omit<Props, 'canLeave'> & { script: BrowserScript }) {
  let paths: string[]
  try {
    paths = recordingInputPaths(script.commands)
  } catch (error) {
    return (
      <p className="graph-error" role="alert">
        {error instanceof Error ? error.message : '请检查脚本参数。'}
      </p>
    )
  }
  if (!paths.length) return null
  const inputs = scriptFields(paths, node.bindings?.inputs)
  const changed = JSON.stringify(inputs) !== JSON.stringify(node.bindings?.inputs ?? [])
  return (
    <section className="grid min-w-0 gap-1.5">
      <div className="flex items-center gap-1">
        <h4>脚本参数 · {paths.length}</h4>
        <HelpTip
          label="脚本参数说明"
          text="默认从前一个节点收到的对象读取。可在输入输出中引用更早的节点或环境变量。同步只补充缺少的字段，不覆盖现有配置。"
        />
      </div>
      <div className="flex flex-wrap gap-1">
        {paths.map((path) => (
          <code key={path} className="break-all rounded bg-muted px-1.5 py-1 text-xs">
            input.{path}
          </code>
        ))}
      </div>
      {(changed || onEditInputs) && (
        <ActionButton
          size="sm"
          variant="outline"
          label={changed ? '同步脚本参数到节点输入' : '配置脚本参数'}
          tooltip={changed ? '按脚本补齐输入字段，再选择上游来源' : '打开节点输入与输出，修改参数来源'}
          onClick={() => {
            if (changed) patch({ bindings: { ...node.bindings, inputs } })
            onEditInputs?.()
          }}
        >
          <Braces aria-hidden />
          {changed ? '同步到节点输入' : '配置脚本参数'}
        </ActionButton>
      )}
    </section>
  )
}

function SensitiveInputs({
  script,
  bindings,
  change,
}: {
  script: BrowserScript
  bindings: ScriptBindings
  change: (bindings: ScriptBindings) => void
}) {
  const credentials = useApiData<Credential[]>(() => api('/credentials'))
  return (
    <section className="grid gap-2">
      <div className="flex items-center gap-1">
        <h4>敏感输入</h4>
        <HelpTip
          label="绑定凭据说明"
          text="用户名和密码可使用同一条登录凭据的不同字段。请勿将密码放在普通输入或会话变量中。"
        />
      </div>
      {script.commands.map((command, i) => {
        const step = command.options?.recorderStepId
        if (!command.options?.replaySensitive || !step) return null
        const current = bindings[step]
        return (
          <label className="grid gap-1.5" key={step}>
            第 {i + 1} 步 · {command.locator?.value || '输入'}
            <ChoiceSelect
              data-tip="从凭据中心选择字段，脚本内不存储明文"
              aria-label={'第 ' + (i + 1) + ' 步凭据'}
              value={current ? JSON.stringify([current.credentialId, current.credentialField]) : ''}
              onValueChange={(nextValue) => {
                const next = { ...bindings }
                if (nextValue) {
                  const [credentialId, credentialField] = JSON.parse(nextValue)
                  next[step] = { credentialId, credentialField }
                } else delete next[step]
                change(next)
              }}
            >
              <option value="">选择凭据字段</option>
              {credentials.data?.flatMap((c) =>
                c.fields.map((field) => (
                  <option key={c.id + field} value={JSON.stringify([c.id, field])}>
                    {c.name} · {field}
                  </option>
                )),
              )}
            </ChoiceSelect>
          </label>
        )
      })}
      {credentials.error && (
        <p role="alert" className="graph-error">
          {credentials.error.message}
        </p>
      )}
      <Link to="/credentials" className="text-link">
        管理凭据
      </Link>
    </section>
  )
}

export function BrowserScriptSettings({ node, patch, canLeave, onEditInputs }: Props) {
  const { config } = node
  const navigate = useNavigate()
  const location = useLocation()
  const id = String(config.scriptId || '')
  const version = Number(config.scriptVersion)
  const list = useApiData<ScriptSummary[]>(() => api('/browser/scripts'))
  const latest = list.data?.find((s) => s.id === id)
  const revision = useApiData<BrowserScript | null>(() => {
    if (!id || !Number.isSafeInteger(version) || version < 1) return Promise.resolve(null)
    return api('/browser/scripts/' + encodeURIComponent(id) + '?version=' + version)
  }, [id, version])
  const current = revision.data?.id === id && revision.data.version === version ? revision.data : null
  function select(script: ScriptSummary) {
    patch({
      name: script.name,
      config: {
        pageGroup: config.pageGroup || 'default',
        scriptId: script.id,
        scriptVersion: script.version,
      },
    })
  }
  function open(edit: boolean) {
    const query = new URLSearchParams({ nodeId: node.id, returnTo: location.pathname + location.search })
    if (edit) {
      query.set('scriptId', id)
      query.set('version', String(version))
    }
    navigate('/recorder?' + query)
  }
  return (
    <div className="script-settings">
      <div className="flex items-center justify-between">
        <label htmlFor="script-library">浏览器脚本</label>
        <ActionButton
          label="刷新脚本库"
          tooltip="重新获取已保存的脚本版本"
          variant="ghost"
          size="icon-sm"
          loading={list.loading}
          onClick={() => void list.refresh()}
        >
          <RefreshCw aria-hidden />
        </ActionButton>
      </div>
      <ChoiceSelect
        id="script-library"
        aria-label="浏览器脚本"
        data-tip="选择脚本，工作流将固定使用所选版本"
        value={id}
        disabled={list.loading}
        onValueChange={(nextValue) => {
          const selected = list.data?.find((s) => s.id === nextValue)
          if (selected) select(selected)
        }}
      >
        <option value="" disabled>
          {list.loading ? '正在读取…' : list.data?.length ? '选择已有脚本' : '还没有脚本，请先录制'}
        </option>
        {id && !latest && <option value={id}>{list.loading ? '正在读取…' : '脚本不存在'}</option>}
        {list.data?.map((s) => (
          <option key={s.id} value={s.id}>
            {s.id === id && current ? current.name : s.name} · v{s.id === id ? version : s.version}
          </option>
        ))}
      </ChoiceSelect>
      {revision.loading && id && <p role="status">正在读取脚本…</p>}
      {(list.error || revision.error) && (
        <p role="alert" className="graph-error">
          {(list.error || revision.error)?.message}
        </p>
      )}
      {current && (
        <div className="script-summary">
          <div className="flex items-center justify-between">
            <strong>{current.commands.length} 个操作</strong>
            <span>v{current.version}</span>
          </div>
          <p className="truncate" data-tip={current.recording.initialUrl || '沿用本次运行中上一个脚本的页面'}>
            {current.recording.initialUrl || '接续当前页面'}
          </p>
          <p>
            {current.commands
              .slice(0, 4)
              .map((c) => actions[c.operation as keyof typeof actions] || c.operation)
              .join(' → ')}
            {current.commands.length > 4 ? ' …' : ''}
          </p>
        </div>
      )}
      {latest && latest.version > version && (
        <ActionButton
          label="使用最新脚本版本"
          tooltip="更新当前节点引用，敏感输入需要重新绑定"
          variant="outline"
          size="sm"
          onClick={() => select(latest)}
        >
          <ArrowUpCircle aria-hidden />
          更新到 v{latest.version}
        </ActionButton>
      )}
      <div className="flex flex-wrap gap-2">
        {current && (
          <ActionButton
            size="sm"
            className="grow"
            label="查看编辑脚本"
            tooltip="前往录制器编辑当前版本"
            disabled={!canLeave}
            onClick={() => open(true)}
          >
            <ExternalLink aria-hidden />
            查看编辑
          </ActionButton>
        )}
        <ActionButton
          size="sm"
          variant={current ? 'outline' : 'default'}
          className="grow"
          label="录制新脚本"
          tooltip="打开浏览器录制器，保存后可返回本节点"
          disabled={!canLeave}
          onClick={() => open(false)}
        >
          <Video aria-hidden />
          录制新脚本
        </ActionButton>
      </div>
      {!canLeave && <p role="status">请先修正未完成的输入，并等待画布保存。</p>}
      {current && <ScriptParameters script={current} node={node} patch={patch} onEditInputs={onEditInputs} />}
      {current?.commands.some((c) => c.options?.replaySensitive) && (
        <SensitiveInputs
          script={current}
          bindings={(config.bindings ?? {}) as ScriptBindings}
          change={(bindings) => patch({ config: { ...config, bindings } })}
        />
      )}
      <div className="grid gap-1.5">
        <div className="flex items-center gap-1">
          浏览器会话
          <HelpTip
            label="浏览器会话说明"
            text="同一次执行中使用相同会话名，可跨脚本继续操作页面。并行分支建议分开命名。"
          />
        </div>
        <Input
          aria-label="浏览器会话"
          value={String(config.pageGroup ?? 'default')}
          placeholder="default"
          onChange={(e) => patch({ config: { ...config, pageGroup: e.target.value } })}
        />
      </div>
    </div>
  )
}
