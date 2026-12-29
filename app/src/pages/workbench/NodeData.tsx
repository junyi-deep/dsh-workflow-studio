import { useRef, useState } from 'react'
import { Braces, CornerDownRight, ListFilter, Plus, Trash2, Variable } from 'lucide-react'
import {
  type DataField,
  type DataType,
  dataTypes,
  fieldTypes,
  fieldProblem,
  safeName,
  upstreamIds,
} from '@dsh-workflow/shared'
import { ActionButton } from '@/components/action-button'
import { HelpTip } from '@/components/context-help'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogHeader,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { ChoiceSelect } from '@/components/choice-select'
import type { WorkflowNode } from '@/lib/types'
import type { Drawing } from './graph'
import './node-data.css'

type Context = { node: WorkflowNode; doc: Drawing }
type Role = '环境变量' | '输入' | '输出'
type Candidate = { group: string; path: string; type?: DataType }
const emptyField = (): DataField => ({ name: '', type: 'string' })
const nodePath = (id: string) =>
  /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(id) ? 'nodes.' + id : 'nodes[' + JSON.stringify(id) + ']'
function references({ node, doc }: Context, role?: Role) {
  const rows: Candidate[] = []
  const upstream = upstreamIds(node.id, doc.edges)
  const byId = new Map(doc.nodes.map((n) => [n.id, n.data.node]))
  function fields(group: string, base: string, items?: DataField[]) {
    for (const field of items ?? []) {
      if (!field.name) continue
      const path = field.name === '$' ? base : base + '.' + field.name
      if (path !== base) rows.push({ group, path, type: field.type })
      fields(group, path, field.fields)
    }
  }
  function sample(group: string, base: string, value: unknown, level = 0) {
    if (!value || typeof value !== 'object' || level >= 4 || rows.length >= 700) return
    for (const [name, child] of Object.entries(value).slice(0, Array.isArray(value) ? 1 : 35)) {
      if (!Array.isArray(value) && !safeName(name)) continue
      const path = base + (Array.isArray(value) ? '[0]' : '.' + name)
      rows.push({ group, path })
      sample(group, path, child, level + 1)
    }
  }
  const incoming = doc.edges.filter((e) => e.target === node.id && e.targetHandle !== 'next')
  const keys: Record<string, string[]> = {
    http: ['status', 'ok', 'body', 'headers', 'url'],
    'ai-decision': ['decision', 'reason', 'confidence'],
    'browser-script': ['extracted', 'last', 'steps'],
    loop: ['item', 'index', 'items', 'results', 'done'],
  }
  if (role === '输出') {
    const group = '本节点原始结果'
    rows.push({ group, path: 'output' })
    for (const key of keys[node.type] ?? []) rows.push({ group, path: 'output.' + key })
  }
  rows.push({ group: role === '输入' ? '连线传入值' : '当前节点输入', path: 'input' })
  const direct = incoming.length === 1 ? byId.get(incoming[0].source) : undefined
  const inputFields =
    role !== '输入' && node.bindings?.inputs?.length ? node.bindings.inputs : direct?.bindings?.outputs
  fields(rows.at(-1)!.group, 'input', inputFields)
  if (!inputFields?.length && direct) {
    const group = rows.at(-1)!.group
    for (const key of keys[direct.type] ?? []) rows.push({ group, path: 'input.' + key })
  }
  if (!inputFields?.length && (!incoming.length || direct?.type.endsWith('-trigger')))
    sample(rows.at(-1)!.group, 'input', doc.meta.exampleInput)
  fields('环境变量', 'env', doc.meta.settings.variables)
  for (const id of upstream) {
    const source = byId.get(id)
    if (!source) continue
    const group = '上游 · ' + source.name
    const path = nodePath(id)
    rows.push({ group, path })
    const outputs = source.bindings?.outputs
    fields(group, path, outputs)
    if (!outputs?.length) {
      if (source.type.endsWith('-trigger')) sample(group, path, doc.meta.exampleInput)
      for (const k of keys[source.type] ?? []) rows.push({ group, path: path + '.' + k })
    }
  }
  rows.push({ group: '工作流初始输入', path: 'run' })
  sample('工作流初始输入', 'run', doc.meta.exampleInput)
  return rows
}

export function ReferenceInput({
  doc,
  node,
  title,
  value,
  change,
  role,
  multiline = false,
  expression = false,
  placeholder,
}: Context & {
  title: string
  value: string
  change: (value: string) => void
  role?: Role
  multiline?: boolean
  expression?: boolean
  placeholder?: string
}) {
  const field = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null)
  const [open, show] = useState(false)
  const [query, search] = useState('')
  const [chosen, choose] = useState('')
  const [suffix, edit] = useState('')
  const rows = open
    ? references({ node, doc }, role).filter((r) =>
        (r.group + ' ' + r.path).toLowerCase().includes(query.trim().toLowerCase()),
      )
    : []
  const normalized = suffix.trim().replace(/^\./, '')
  const valid =
    !normalized || /^(?:[\p{L}_][\p{L}\p{N}_]*|\[\d+\])(?:\.[\p{L}_][\p{L}\p{N}_]*|\[\d+\])*$/u.test(normalized)
  const path = chosen + (normalized ? (normalized.startsWith('[') ? '' : '.') + normalized : '')
  const insert = (ref: string) => {
    const control = field.current
    const token = expression ? ref : '{{' + ref + '}}'
    const start = control?.selectionStart ?? value.length
    const end = control?.selectionEnd ?? start
    const replace = !!role && /^\s*\{\{[^{}]+\}\}\s*$/.test(value) && start === end
    change(replace ? token : value.slice(0, start) + token + value.slice(end))
    show(false)
    const pos = (replace ? 0 : start) + token.length
    requestAnimationFrame(() => {
      control?.focus()
      control?.setSelectionRange(pos, pos)
    })
  }
  const props = {
    'aria-label': title,
    className: 'graph-json',
    value,
    placeholder,
    spellCheck: false,
    ref: (el: HTMLInputElement | HTMLTextAreaElement | null) => {
      field.current = el
    },
  }
  return (
    <div className={'flow-ref' + (multiline ? ' multiline' : '')}>
      {multiline ? (
        <Textarea {...props} onChange={(e) => change(e.target.value)} />
      ) : (
        <Input {...props} onChange={(e) => change(e.target.value)} />
      )}
      <ActionButton
        size="icon-sm"
        variant="ghost"
        label={title + ' · 引用变量'}
        tooltip="在光标处插入上游输出、当前输入或环境变量"
        onClick={() => {
          choose('')
          search('')
          edit('')
          show(true)
        }}
      >
        <Braces aria-hidden />
      </ActionButton>
      {open && (
        <Dialog open onOpenChange={show}>
          <DialogContent className="flow-ref-picker sm:max-w-md" onCloseAutoFocus={(e) => e.preventDefault()}>
            <DialogHeader>
              <DialogTitle>引用变量</DialogTitle>
              <DialogDescription>
                {node.name} · {title}
              </DialogDescription>
            </DialogHeader>
            <Input
              type="search"
              aria-label="搜索变量"
              placeholder="搜索节点名、标识或字段"
              value={query}
              onChange={(e) => search(e.target.value)}
            />
            <div className="flow-ref-list pretty-scroll">
              {rows.map((r, index) => (
                <div key={r.path + index}>
                  {rows[index - 1]?.group !== r.group && <div className="flow-ref-group">{r.group}</div>}
                  <div className="flow-ref-option">
                    <button type="button" data-tip={'插入 ' + r.path} onClick={() => insert(r.path)}>
                      <code>{r.path}</code>
                      <span>{r.type ? fieldTypes[r.type] : ''}</span>
                    </button>
                    <ActionButton
                      size="icon-sm"
                      variant="ghost"
                      label={'指定 ' + r.path + ' 子路径'}
                      tooltip="指定对象子字段或数组下标"
                      onClick={() => {
                        choose(r.path)
                        edit('')
                      }}
                    >
                      <CornerDownRight aria-hidden />
                    </ActionButton>
                  </div>
                </div>
              ))}
              {!rows.length && (
                <p className="text-muted-foreground text-xs p-3">没有匹配项。只能引用已连接的上游节点。</p>
              )}
            </div>
            {chosen && (
              <div className="space-y-2">
                <code className="block break-all text-xs">{path}</code>
                <div className="flex items-center gap-2">
                  <Input
                    aria-label="子字段路径"
                    placeholder="例如 customer.name 或 items[0].id"
                    value={suffix}
                    onChange={(e) => edit(e.target.value)}
                  />
                  <Button size="sm" disabled={!valid} onClick={() => insert(path)}>
                    插入
                  </Button>
                </div>
                {!valid && <p className="graph-error">请用点连接子字段，数组下标写成 [0]。</p>}
              </div>
            )}
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}

const examples: Partial<Record<DataType, string>> = {
  array: '[1, 2]',
  object: '{"id": 1}',
  record: '{"id": 1}',
  boolean: 'true / false',
  number: '0',
}

function Fields({
  context,
  role,
  items,
  change,
  level = 0,
  parent = '',
}: {
  context?: Context
  role: Role
  items: DataField[]
  change: (fields: DataField[]) => void
  level?: number
  parent?: string
}) {
  const environment = role === '环境变量'
  const variables = context?.doc.meta.settings.variables ?? []
  return (
    <div className="flow-data-fields">
      {items.map((field, index) => {
        const id = parent + (index + 1)
        const label = role + ' ' + id
        const error = fieldProblem(field, items, environment, level)
        const patch = (next: Partial<DataField>) =>
          change(items.map((item, i) => (i === index ? { ...item, ...next } : item)))
        const inputTitle = label + (environment ? ' 默认值' : ' 取值')
        return (
          <div className={'flow-data-row' + (environment ? ' variable' : '')} key={index}>
            <div className="flow-data-head">
              <Input
                aria-label={label + ' 名称'}
                aria-invalid={!!error}
                value={field.name}
                placeholder="字段名"
                onChange={(e) => patch({ name: e.target.value })}
              />
              <ChoiceSelect
                aria-label={label + ' 类型'}
                value={field.type}
                onValueChange={(type) =>
                  patch({ type: type as DataType, fields: type === 'object' ? field.fields : undefined })
                }
              >
                {dataTypes.map((type) => (
                  <option key={type} value={type}>
                    {fieldTypes[type]}
                  </option>
                ))}
              </ChoiceSelect>
              <ActionButton
                size="icon-sm"
                variant="ghost"
                label={'删除' + label}
                tooltip={'删除' + (field.name || label) + '及其子字段'}
                onClick={() => change(items.filter((_, i) => i !== index))}
              >
                <Trash2 aria-hidden />
              </ActionButton>
            </div>
            {context ? (
              <ReferenceInput
                {...context}
                value={field.value ?? ''}
                role={role}
                title={inputTitle}
                change={(value) => patch({ value })}
                placeholder={'留空取同名字段，或点右侧引用'}
              />
            ) : (
              <Input
                aria-label={inputTitle}
                placeholder={examples[field.type] ?? '默认值（可选）'}
                value={field.value ?? ''}
                onChange={(e) => patch({ value: e.target.value })}
              />
            )}
            <div className="flow-data-options">
              <label>
                <input
                  type="checkbox"
                  aria-label={label + ' 非空'}
                  checked={!!field.required}
                  onChange={(e) => patch({ required: e.target.checked })}
                />
                非空
              </label>
              {role === '输出' && (
                <ChoiceSelect
                  aria-label={label + ' 写入环境变量'}
                  data-tip="节点成功后写入所选变量，留空只传给下游"
                  value={field.assign ?? ''}
                  onValueChange={(v) => patch({ assign: v || undefined })}
                >
                  <option value="">{variables.length ? '不写入环境变量' : '先在画布左上定义变量'}</option>
                  {field.assign && !variables.some((v) => v.name === field.assign) && (
                    <option value={field.assign} disabled>
                      已移除 · {field.assign}
                    </option>
                  )}
                  {variables.map((v) => (
                    <option key={v.name} value={v.name}>
                      {'→ ' + v.name}
                    </option>
                  ))}
                </ChoiceSelect>
              )}
            </div>
            {error && (
              <div role="alert" className="graph-error">
                {error}
              </div>
            )}
            {field.type === 'object' && !environment && (
              <>
                {field.fields?.length ? (
                  <div className="flow-data-nested">
                    <Fields
                      role={role}
                      context={context}
                      items={field.fields}
                      change={(fields) => patch({ fields })}
                      level={level + 1}
                      parent={id + '.'}
                    />
                  </div>
                ) : null}
                {level < 8 && (
                  <ActionButton
                    label={label + ' 添加子字段'}
                    size="sm"
                    variant="ghost"
                    tooltip="为对象定义下一级字段"
                    onClick={() => patch({ fields: [...(field.fields ?? []), emptyField()] })}
                  >
                    <Plus aria-hidden />
                    子字段
                  </ActionButton>
                )}
              </>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function NodeData({ doc, node, change }: Context & { change: (value: WorkflowNode['bindings']) => void }) {
  const edges = doc.edges.filter((e) => e.target === node.id && e.targetHandle !== 'next')
  const source = edges.length === 1 ? doc.nodes.find((n) => n.id === edges[0].source)?.data.node.name : undefined
  const groups = ['inputs', 'outputs'] as const
  return (
    <div className="flow-data">
      {groups.map((group) => {
        const role = group === 'inputs' ? '输入' : '输出'
        const fields = node.bindings?.[group] ?? []
        const apply = (list: DataField[]) => change({ ...node.bindings, [group]: list })
        return (
          <section key={group}>
            <div className="flow-data-title">
              <strong>{role}</strong>
              <HelpTip
                label={role + '映射说明'}
                text={
                  group === 'inputs'
                    ? '默认接收前驱的输出。添加字段可组合成对象，单个字段命名为 $ 时传递整个值。点击右侧花括号选择变量。'
                    : '默认传出执行结果。用 output 引用原始结果，input 表示映射后的输入。只有节点成功才会写入环境变量。'
                }
              />
              <ActionButton
                className="ml-auto"
                variant="outline"
                size="sm"
                label={'添加' + role + '字段'}
                tooltip={'声明' + role + '字段、类型和取值来源'}
                onClick={() => apply([...fields, emptyField()])}
              >
                <Plus aria-hidden />
                添加
              </ActionButton>
            </div>
            {!fields.length ? (
              <div className="flow-data-default">
                {group === 'inputs'
                  ? edges.length
                    ? source
                      ? '自动接收 · ' + source
                      : '自动汇集 ' + edges.length + ' 个前驱'
                    : '使用运行输入'
                  : '原样传递节点结果'}
              </div>
            ) : (
              <Fields context={{ doc, node }} role={role} items={fields} change={apply} />
            )}
          </section>
        )
      })}
    </div>
  )
}

export function EnvironmentButton({
  doc,
  locked,
  save,
}: {
  doc: Drawing
  locked: boolean
  save: (list: DataField[]) => void
}) {
  const [open, show] = useState(false)
  const [fields, set] = useState<DataField[]>([])
  const count = doc.meta.settings.variables?.length ?? 0
  const invalid = fields.some((f) => fieldProblem(f, fields, true))
  return (
    <>
      <ActionButton
        label="环境变量"
        className="graph-float-button"
        variant="outline"
        size="sm"
        tooltip="管理本次执行中各节点可读写的变量"
        onClick={() => {
          set(doc.meta.settings.variables ?? [])
          show(true)
        }}
      >
        <Variable aria-hidden />
        <span className="hidden md:inline">环境变量</span>
        {count > 0 && <span>{count}</span>}
      </ActionButton>
      {open && (
        <Dialog open onOpenChange={show}>
          <DialogContent className="flow-env-dialog sm:max-w-2xl">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-1.5">
                环境变量
                <HelpTip
                  label="环境变量说明"
                  text="每次执行独立初始化。变量可由节点输出更新，流程结束后不会带入下一次执行。敏感值请使用凭据。"
                />
              </DialogTitle>
              <DialogDescription>
                用 <code>{'{{env.变量名}}'}</code> 引用。勾选非空后，启动时必须有值。
              </DialogDescription>
            </DialogHeader>
            <fieldset disabled={locked} className="min-w-0 flow-env-content pretty-scroll">
              {fields.length > 0 && (
                <div className="flow-env-caption" aria-hidden>
                  <span>变量名</span>
                  <span>类型</span>
                  <span>默认值</span>
                </div>
              )}
              <Fields role="环境变量" items={fields} change={set} />
              <ActionButton
                size="sm"
                label="添加环境变量"
                variant="outline"
                tooltip="新增一个可设置默认值的变量"
                onClick={() => set([...fields, emptyField()])}
              >
                <Plus aria-hidden />
                添加变量
              </ActionButton>
            </fieldset>
            <DialogFooter>
              <Button variant="outline" onClick={() => show(false)}>
                {locked ? '关闭' : '取消'}
              </Button>
              {!locked && (
                <Button
                  disabled={invalid}
                  onClick={() => {
                    save(fields)
                    show(false)
                  }}
                >
                  应用变量
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}

export function RunVariables({
  fields,
  values,
  change,
}: {
  fields: DataField[]
  values: Record<string, string>
  change: (next: Record<string, string>) => void
}) {
  if (!fields.length) return null
  return (
    <div className="flow-run-env">
      <div className="flow-data-title">
        <ListFilter size={14} aria-hidden />
        <strong>本次环境变量</strong>
        <HelpTip text="仅覆盖本次执行，不会修改工作流默认值。对象和数组请填写 JSON。" />
      </div>
      {fields.map((f) => (
        <label key={f.name}>
          <span>
            {f.name}
            {f.required ? ' *' : ''}
          </span>
          <Input
            aria-label={'运行变量 ' + f.name}
            value={values[f.name] ?? f.value ?? ''}
            onChange={(e) => change({ ...values, [f.name]: e.target.value })}
            placeholder={fieldTypes[f.type]}
          />
        </label>
      ))}
    </div>
  )
}
