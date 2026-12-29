import { WorkflowFolder } from '../library/Folders'
import { ScheduleEditor, TimezonePicker } from '@/components/schedule-editor'
import { WorkflowWorkspace } from '@/components/workflow-workspace'
import { useId, useState, type ReactNode } from 'react'
import { ChevronDown, CirclePlay, ExternalLink, FlaskConical, Search, X } from 'lucide-react'
import { Link } from 'react-router'
import { ActionButton } from '@/components/action-button'
import { HelpTip } from '@/components/context-help'
import { EnableNode } from './EnableNode'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ChoiceSelect } from '@/components/choice-select'
import { Switch } from '@/components/ui/switch'
import { useApiData } from '@/hooks/use-api'
import { api, apiAll, jsonBody } from '@/lib/api'
import { formatDuration, prettyJson } from '@/lib/format'
import type { Credential, DshResource, NodeDefinition, WorkflowNode, WorkflowRecord } from '@/lib/types'
import { categories, names, type Drawing, type Field, type Schema } from './graph'
import { BrowserScriptSettings } from './BrowserScriptSettings'
import { NodeIcon } from './GraphView'
import { AdvancedEditor } from './AdvancedEditor'
import { problem } from './editor'
import { withVariables } from './variables'
import { RunVariables, NodeData, ReferenceInput } from './NodeData'

export function Palette({
  catalog,
  error,
  add,
  close,
}: {
  catalog: NodeDefinition[]
  error?: string
  add: (node: NodeDefinition) => void
  close: () => void
}) {
  const [query, setQuery] = useState('')
  const [hidden, setHidden] = useState<string[]>([])
  const groups = Array.from(new Set([...Object.keys(categories), ...catalog.map((item) => item.category)]))
  const filtered = catalog.filter(
    (item) =>
      item.type !== 'retry' &&
      [item.name, item.type, categories[item.category], item.description, names[item.type]]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  )
  return (
    <aside aria-label="节点库" className="graph-palette">
      <div className="panel-title">
        <h2>节点库</h2>
        <ActionButton
          variant="ghost"
          size="icon-sm"
          label="收起节点库"
          tooltip="收起节点库，扩展画布"
          onClick={close}
        >
          <X aria-hidden />
        </ActionButton>
      </div>
      <div className="relative mx-3 mb-2">
        <Search className="absolute top-2 left-2.5 size-4 text-muted-foreground" aria-hidden />
        <Input
          aria-label="搜索节点"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索节点"
          className="h-8 pl-8 text-xs"
        />
      </div>
      <div className="pretty-scroll min-h-0 flex-1 overflow-auto px-2 pb-4">
        {error && (
          <p role="alert" className="graph-error">
            {error}
          </p>
        )}
        {!filtered.length && !error && <p className="p-3 text-xs text-muted-foreground">没有找到节点</p>}
        {groups.map((category) => {
          const list = filtered.filter((item) => item.category === category)
          const expanded = query.length > 0 || !hidden.includes(category)
          const label = categories[category] || category
          if (!list.length) return null
          return (
            <section key={category} className="graph-group">
              <ActionButton
                tooltip={(expanded ? '收起' : '展开') + label}
                label={label + '分类'}
                variant="ghost"
                size="sm"
                aria-expanded={expanded}
                onClick={() => {
                  setQuery('')
                  setHidden(expanded ? [...hidden, category] : hidden.filter((v) => v !== category))
                }}
              >
                <ChevronDown className={expanded ? '' : '-rotate-90'} aria-hidden />
                <span>{label}</span>
                <span className="ml-auto font-normal tabular-nums">{list.length}</span>
              </ActionButton>
              {expanded &&
                list.map((item) =>
                  !item.available ? (
                    <EnableNode key={item.type} item={item} add={add} catalog={catalog} />
                  ) : (
                    <ActionButton
                      key={item.type}
                      className="graph-library-item"
                      variant="ghost"
                      draggable
                      tooltip={'点击添加或拖入画布 · ' + (names[item.type] || item.name)}
                      label={`${names[item.type] || item.name} · ${item.name} ${category} · ${item.type}`}
                      onClick={() => add(item)}
                      onDragStart={(event) => {
                        event.dataTransfer.setData('application/dsh-node', item.type)
                        event.dataTransfer.effectAllowed = 'move'
                      }}
                    >
                      <NodeIcon type={item.type} category={category} />
                      <span className="min-w-0 truncate">{names[item.type] ?? item.name}</span>
                    </ActionButton>
                  ),
                )}
            </section>
          )
        })}
      </div>
    </aside>
  )
}

export function Choice({
  title,
  value,
  options,
  set,
  searchable,
  agents,
}: {
  searchable?: boolean
  agents?: boolean
  title: string
  value: string
  options: [string, string][]
  set: (value: string) => void
}) {
  return (
    <ChoiceSelect searchable={searchable} className="w-full" value={value} onValueChange={set} aria-label={title}>
      {options.map(([key, name]) => (
        <option key={key} value={key} data-agent={agents && key !== '__none' ? name : undefined}>
          {name}
        </option>
      ))}
    </ChoiceSelect>
  )
}

function FieldRow({
  title,
  children,
  description,
  required,
}: {
  title: string
  children: ReactNode
  description?: string
  required?: boolean
}) {
  return (
    <div className="graph-field">
      <div className="flex items-center text-xs font-medium">
        {title}
        {required && <span className="ml-1 text-[var(--yi-danger)]">*</span>}
        {description && <HelpTip text={description} label={title + '说明'} />}
      </div>
      {children}
    </div>
  )
}

type Directory = {
  available: boolean
  reason?: string
  presets?: DshResource[]
  parents?: DshResource[]
  skills?: DshResource[]
}
type Candidate = { id: string; label: string; detail?: string; provider?: string }
function ResourceField({
  resource,
  title,
  value,
  onChange,
  workflowId,
  config,
  nodeType,
}: {
  resource: NonNullable<Field['x-resource']>
  title: string
  value: string
  config: WorkflowNode['config']
  nodeType: string
  onChange: (value?: string, provider?: string) => void
  workflowId?: string
}) {
  const id = useId()
  const parentId = resource === 'skills' ? String(config.parentId || '') : ''
  const result = useApiData(async (): Promise<Candidate[]> => {
    if (resource === 'workflows')
      return (await apiAll<WorkflowRecord>('/workflows'))
        .filter((item) => item.id !== workflowId)
        .map((item) => ({
          id: item.id,
          label: item.definition.name + ' · v' + item.version,
          detail: item.definition.description,
        }))
    if (resource === 'credentials')
      return (await api<Credential[]>('/credentials'))
        .filter((item) => nodeType !== 'http' || item.type !== 'database')
        .map((item) => ({ id: item.id, label: item.name + ' · ' + item.type + ' · ' + item.id.slice(0, 8) }))
    const endpoint =
      '/dsh/' +
      (resource === 'parents' ? 'agents' : resource) +
      (parentId ? '?parentId=' + encodeURIComponent(parentId) : '')
    const result = await api<Directory | DshResource[]>(endpoint)
    if (!Array.isArray(result) && !result.available) throw new Error(result.reason || '宿主目录暂不可用')
    const raw = Array.isArray(result)
      ? result
      : resource === 'parents'
        ? result.parents
        : resource === 'agents'
          ? result.presets
          : result.skills
    return (
      (raw ?? [])
        .filter((item) => !item.unavailable && item.enabled !== false)
        // A child Agent gets its model from the DSH session. The local bridge
        // is a direct generation route, not a child Agent model ID.
        .filter((item) => !(resource === 'models' && nodeType === 'agent' && item.provider === 'dsh-agent-bridge'))
        .map((item) => ({
          id: item.id || item.name,
          label: [item.name || item.id, item.provider, item.status].filter(Boolean).join(' · '),
          detail: typeof item.description === 'string' ? item.description : undefined,
          provider: typeof item.provider === 'string' ? item.provider : undefined,
        }))
    )
  }, [resource, workflowId, parentId, nodeType])
  const [search, setSearch] = useState('')
  const options = result.data ?? []
  // Match both parts exactly. A saved model without an explicit provider must
  // remain selectable even when a client with the same model ID appears.
  const provider = resource === 'models' && typeof config.provider === 'string' ? config.provider : ''
  const selected = options.find(
    (item) => item.id === value && (resource !== 'models' || (item.provider ?? '') === provider),
  )
  const previous = [value, provider].filter(Boolean).join(' · ')
  const key = (item: Candidate) => JSON.stringify([item.id, item.provider])
  const matches = options.filter(
    (item) =>
      item === selected ||
      [item.label, item.id, item.detail].join(' ').toLowerCase().includes(search.toLowerCase()),
  )
  return (
    <>
      <Input
        type="search"
        aria-label={'搜索' + title}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder={'搜索' + title}
        aria-controls={id}
      />
      <div id={id} className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          <Choice
            title={title}
            agents={resource === 'agents' || resource === 'parents' || resource === 'models'}
            searchable={false}
            value={selected ? key(selected) : value ? '__current' : '__none'}
            options={[
              ['__none', resource === 'parents' ? '自动 · 跟随工作流设置' : '未选择'],
              ...(value && !selected ? [['__current', previous] as [string, string]] : []),
              ...matches.map((item) => [key(item), item.label] as [string, string]),
            ]}
            set={(next) => {
              const entry = options.find((item) => key(item) === next)
              if (entry || next === '__none') onChange(entry?.id, entry?.provider)
            }}
          />
        </div>
        {resource === 'parents' && !value && options.length > 1 && (
          <HelpTip
            label="父会话说明"
            text="指定父会话可覆盖工作流绑定。未设置工作区时，多个活动会话需要明确选择。"
          />
        )}
        {selected?.detail && <HelpTip label={selected.label + '详情'} text={selected.detail} />}
      </div>
      {result.error && <p className="graph-error">{result.error.message}</p>}
      {!result.loading && !result.error && !matches.length && (
        <div className="text-xs text-muted-foreground">
          无匹配项{' '}
          {resource === 'credentials' && (
            <Link to="/credentials" className="underline">
              管理凭据
            </Link>
          )}
        </div>
      )}
    </>
  )
}

function JsonField({
  title,
  value,
  invalid,
  save,
  objectOnly = false,
  rows = 5,
}: {
  title: string
  value: unknown
  invalid?: string
  save: (next: unknown, invalid?: string) => void
  objectOnly?: boolean
  rows?: number
}) {
  const [editing, setEditing] = useState<string>()
  const text = invalid ?? editing ?? (value === undefined ? '' : JSON.stringify(value, null, 2))
  function parse(raw: string) {
    if (!raw.trim() && !objectOnly) return undefined
    const parsed = JSON.parse(raw)
    if (objectOnly && (!parsed || Array.isArray(parsed) || typeof parsed !== 'object'))
      throw new Error('配置必须是有效 JSON 对象')
    return parsed
  }
  function change(raw: string) {
    setEditing(raw)
    try {
      save(parse(raw))
    } catch {
      save(value, raw)
    }
  }
  return (
    <>
      <Textarea
        value={text}
        aria-label={title}
        rows={rows}
        className="graph-json"
        style={{ minHeight: rows * 18 + 14 }}
        aria-invalid={invalid !== undefined}
        spellCheck={false}
        placeholder={objectOnly ? '{}' : 'JSON 值'}
        onBlur={() => setEditing(undefined)}
        onChange={(e) => change(e.target.value)}
      />
      <AdvancedEditor
        title={title}
        value={text}
        validate={parse}
        apply={(raw) => {
          setEditing(undefined)
          save(parse(raw))
        }}
      />
      {invalid !== undefined && (
        <p role="alert" className="graph-error">
          {objectOnly ? '配置必须是有效 JSON 对象' : '请输入有效的 JSON 值'}
        </p>
      )}
    </>
  )
}

type Update = (modify: (doc: Drawing) => Drawing, group?: string) => void
type SettingsProps = {
  canLeave?: boolean
  node: WorkflowNode
  definition?: NodeDefinition
  doc: Drawing
  update: Update
  workflowId?: string
}
function ConfigFields({ node, definition, doc, update, workflowId }: SettingsProps) {
  const schema = definition?.configSchema as Schema | undefined
  const model = node.type === 'model' || node.type === 'ai-decision'
  const local = model && node.config.provider === 'dsh-agent-bridge' && node.config.model === 'claude-code'
  const advanced = ['provider', 'temperature', 'maxTokens', 'parameters']
  const properties = Object.entries(schema?.properties ?? {}).filter(
    ([key]) => !local || !advanced.slice(1).includes(key),
  )
  if (model) properties.sort(([a], [b]) => Number(advanced.includes(a)) - Number(advanced.includes(b)))
  const [raw, setRaw] = useState(!properties.length || node.id + '/json' in doc.fields)
  const invalid = Object.keys(doc.fields).some((key) => key.startsWith(node.id + '/'))
  const save = (key: string | null, value: unknown, invalid?: string, provider?: string) => {
    const field = node.id + '/' + (key === null ? 'json' : 'property/' + key)
    update((current) => {
      const fields = { ...current.fields }
      if (invalid === undefined) delete fields[field]
      else fields[field] = invalid
      const nodes = current.nodes.map((n) => {
        if (n.id !== node.id || invalid !== undefined) return n
        const config = key === null ? (value as Record<string, unknown>) : { ...n.data.node.config, [key]: value }
        if (key !== null && value === undefined) delete config[key]
        if (key === 'parentId') delete config.skill
        if (key === 'model') {
          if (provider) config.provider = provider
          else delete config.provider
        }
        return { ...n, data: { ...n.data, node: { ...n.data.node, config } } }
      })
      return { ...current, nodes, fields }
    }, field)
  }
  return (
    <>
      {properties.length > 0 && (
        <div className="flex gap-1 rounded-lg bg-secondary p-0.5">
          {['参数表单', 'JSON'].map((label, index) => (
            <Button
              key={label}
              className={'h-7 flex-1 text-xs ' + (raw === Boolean(index) ? 'bg-card shadow-xs' : '')}
              variant="ghost"
              aria-pressed={raw === Boolean(index)}
              disabled={invalid && raw !== Boolean(index)}
              onClick={() => setRaw(Boolean(index))}
            >
              {label}
            </Button>
          ))}
        </div>
      )}
      {raw ? (
        <FieldRow title="节点配置 JSON" description="凭据请使用引用 ID，避免在配置里写入密钥。">
          <JsonField
            title="节点配置 JSON"
            value={node.config}
            objectOnly
            invalid={doc.fields[node.id + '/json']}
            save={(v, error) => save(null, v, error)}
            rows={12}
          />
        </FieldRow>
      ) : (
        properties.map(([key, field]) => {
          const title = field.title || key
          const value = node.config[key]
          const required = schema?.required?.includes(key)
          const type = field.type
          const change = (next: unknown) => save(key, next)
          const resource = field['x-resource']
          const isJson =
            type === 'array' ||
            type === 'object' ||
            !type ||
            Array.isArray(type) ||
            (value !== null && typeof value === 'object')
          const current = String(value ?? '')
          if (key === 'cron' && node.type === 'schedule-trigger') {
            const zone = String(node.config.timezone || doc.meta.settings.timezone || 'Asia/Shanghai')
            return <ScheduleEditor key={key} cron={current} timezone={zone} change={change} />
          }
          if (key === 'timezone' && node.type === 'schedule-trigger') {
            return (
              <FieldRow key={key} title={title}>
                <TimezonePicker
                  value={current}
                  inherit
                  label={title}
                  change={(zone) => change(zone || undefined)}
                />
              </FieldRow>
            )
          }
          return (
            <FieldRow
              key={key}
              title={title}
              description={
                local && key === 'model'
                  ? '使用本机 Claude Code 的模型和采样设置。只发送提示词，调用会消耗模型额度。'
                  : field.description
              }
              required={required}
            >
              {resource ? (
                <ResourceField
                  title={title}
                  nodeType={node.type}
                  resource={resource}
                  config={node.config}
                  value={current}
                  onChange={(v, provider) => save(key, v, undefined, provider)}
                  workflowId={workflowId}
                />
              ) : field.enum ? (
                <Choice
                  title={title}
                  value={current}
                  options={field.enum.map((item) => [String(item), String(item)])}
                  set={(next) => change(field.enum?.find((v) => String(v) === next))}
                />
              ) : type === 'boolean' ? (
                <Switch checked={Boolean(value)} aria-label={title} onCheckedChange={change} />
              ) : (key === 'template' && (value === undefined || typeof value === 'string')) ||
                /prompt|^rule$|^condition$|^expression$/i.test(key) ||
                (key === 'query' && node.type === 'knowledge-search') ? (
                <ReferenceInput
                  doc={doc}
                  node={node}
                  title={title}
                  value={current}
                  multiline
                  change={change}
                  expression={['condition', 'expression'].includes(key)}
                />
              ) : isJson ? (
                <JsonField
                  title={title}
                  value={value}
                  invalid={doc.fields[node.id + '/property/' + key]}
                  save={(v, error) => save(key, v, error)}
                />
              ) : type === 'integer' || type === 'number' ? (
                <Input
                  type="number"
                  aria-label={title}
                  value={current}
                  min={field.minimum}
                  max={field.maximum}
                  onChange={(event) => change(event.target.value ? Number(event.target.value) : undefined)}
                />
              ) : key === 'code' && node.type.startsWith('code-') ? (
                <>
                  <Textarea
                    aria-label={title}
                    className="graph-json"
                    value={current}
                    rows={8}
                    onChange={(e) => change(e.target.value)}
                  />
                  <AdvancedEditor title={title} value={current} language={node.type.slice(5)} apply={change} />
                </>
              ) : /prompt|template|expression|code|query|sql|condition/i.test(key) ? (
                <Textarea
                  aria-label={title}
                  className="graph-json"
                  value={current}
                  onChange={(e) => change(e.target.value)}
                />
              ) : (
                <Input aria-label={title} value={current} onChange={(e) => change(e.target.value)} />
              )}
            </FieldRow>
          )
        })
      )}
      {invalid && (
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            update((current) => ({
              ...current,
              fields: Object.fromEntries(
                Object.entries(current.fields).filter(([key]) => !key.startsWith(node.id + '/')),
              ),
            }))
          }
        >
          放弃无效配置
        </Button>
      )}
    </>
  )
}

export function WorkflowSettings({ doc, update, id }: { doc: Drawing; update: Update; id?: string }) {
  const { meta } = doc
  const change = (patch: Partial<typeof meta>) =>
    update((current) => ({ ...current, meta: { ...current.meta, ...patch } }), 'meta.' + Object.keys(patch)[0])
  const [tags, setTags] = useState<string>()
  return (
    <div className="graph-fields">
      <WorkflowWorkspace id={id} settings={meta.settings} onChange={(settings) => change({ settings })} />
      <FieldRow title="工作流说明">
        <Textarea
          aria-label="工作流说明"
          value={meta.description}
          onChange={(e) => change({ description: e.target.value })}
          placeholder="描述目标、输入和结果"
        />
      </FieldRow>
      <FieldRow title="分类目录">
        <WorkflowFolder path={meta.category} change={(category) => change({ category })} />
      </FieldRow>
      <FieldRow title="标签">
        <Input
          aria-label="标签（逗号分隔）"
          placeholder="使用逗号分隔"
          value={tags ?? meta.tags.join(', ')}
          onBlur={() => setTags(undefined)}
          onChange={(e) => {
            setTags(e.target.value)
            change({
              tags: e.target.value
                .split(/[,，]/)
                .map((tag) => tag.trim())
                .filter(Boolean)
                .slice(0, 20),
            })
          }}
        />
      </FieldRow>
      {(
        [
          ['maxConcurrency', '最大并发', 1, 100],
          ['maxExecutionMs', '执行超时（ms）', 1000, 86400000],
          ['maxLoopIterations', '最大循环次数', 1, 100000],
          ['maxSubworkflowDepth', '子流程嵌套上限', 1, 20],
        ] as const
      ).map(([key, caption, min, max]) => (
        <FieldRow title={caption} key={key}>
          <Input
            aria-label={caption}
            type="number"
            min={min}
            max={max}
            value={meta.settings[key]}
            onChange={(e) => change({ settings: { ...meta.settings, [key]: Number(e.target.value) } })}
          />
        </FieldRow>
      ))}
      <FieldRow title="时区">
        <TimezonePicker
          label="时区"
          value={meta.settings.timezone}
          change={(timezone) => change({ settings: { ...meta.settings, timezone } })}
        />
      </FieldRow>
      {id && (
        <Link to={'/versions?workflowId=' + id} className="text-xs underline">
          查看版本历史
        </Link>
      )}
    </div>
  )
}

function TestNode({
  node,
  disabled,
  variables = [],
}: {
  node: WorkflowNode
  disabled: boolean
  variables?: Drawing['meta']['settings']['variables']
}) {
  const [values, changeValues] = useState<Record<string, string>>({})
  const [input, setInput] = useState('{}')
  const [result, setResult] = useState<{ state: string; output: unknown; durationMs: number; error?: string }>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const blocked =
    node.type.endsWith('-trigger') ||
    [
      'human-approval',
      'wait',
      'subworkflow',
      'loop',
      'for',
      'while',
      'break',
      'continue',
      'parallel',
      'join',
      'merge',
      'file-write',
      'error-handler',
    ].includes(node.type) ||
    (node.type === 'sqlite' && node.config.write === true) ||
    (node.type.startsWith('browser') && !['browser-open', 'browser-navigate'].includes(node.type))
  if (blocked)
    return (
      <p className="text-xs leading-5 text-muted-foreground">
        此节点依赖完整工作流的运行状态，请使用顶部的运行操作。
      </p>
    )
  async function run() {
    setError('')
    setResult(undefined)
    setBusy(true)
    try {
      const value = JSON.parse(input)
      setResult(
        await api('/nodes/test', {
          method: 'POST',
          ...jsonBody({ node, variables, input: withVariables(value, variables, values), confirmRisk: confirmed }),
        }),
      )
    } catch (cause) {
      setError(cause instanceof SyntaxError ? '输入必须是有效的 JSON' : problem(cause))
    } finally {
      setBusy(false)
      setConfirmed(false)
    }
  }
  return (
    <>
      <RunVariables fields={variables} values={values} change={changeValues} />
      <FieldRow title="测试输入 JSON">
        <Textarea
          aria-label="测试输入 JSON"
          className="graph-json"
          rows={6}
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
      </FieldRow>
      <AdvancedEditor title="测试输入 JSON" value={input} apply={setInput} />
      <label className="flex items-start gap-2 text-xs leading-5">
        <input
          className="mt-1"
          type="checkbox"
          checked={confirmed}
          onChange={(e) => setConfirmed(e.target.checked)}
        />
        允许实际执行该节点，包括配置中的外部请求或写入操作。
      </label>
      <ActionButton
        tooltip="仅执行当前节点并读取结果"
        label="试运行节点"
        size="sm"
        loading={busy}
        disabled={disabled || !confirmed}
        onClick={() => void run()}
      >
        <CirclePlay aria-hidden />
        试运行节点
      </ActionButton>
      {error && (
        <p role="alert" className="graph-error">
          {error}
        </p>
      )}
      {result && (
        <>
          <p className="text-xs">
            {result.state === 'SUCCESS' ? '运行成功' : '运行失败'} · {formatDuration(result.durationMs)}
          </p>
          <pre className="graph-output">{result.error || prettyJson(result.output)}</pre>
        </>
      )}
    </>
  )
}

export function NodeSettings(props: SettingsProps) {
  const { node, update, doc, definition } = props
  const [tab, setTab] = useState<'config' | 'bindings' | 'strategy' | 'test'>('config')
  const patch = (values: Partial<WorkflowNode>) =>
    update(
      (current) => ({
        ...current,
        nodes: current.nodes.map((n) =>
          n.id === node.id ? { ...n, data: { ...n.data, node: { ...n.data.node, ...values } } } : n,
        ),
      }),
      node.id + '/' + Object.keys(values)[0],
    )
  return (
    <>
      <div className="flex items-center gap-2 px-3 pt-1 pb-3">
        <NodeIcon type={node.type} category={definition?.category} config={node.config} />
        <div className="min-w-0 flex-1">
          <Input
            value={node.name}
            aria-label="节点名称"
            className="h-7 border-transparent px-1 text-sm font-semibold shadow-none"
            onChange={(e) => patch({ name: e.target.value })}
          />
          <p className="truncate px-1 font-mono text-[10px] text-muted-foreground">{node.id}</p>
        </div>
      </div>
      <div className="graph-tabs flow-node-tabs">
        <Button size="sm" variant="ghost" aria-pressed={tab === 'config'} onClick={() => setTab('config')}>
          参数
        </Button>
        <Button size="sm" variant="ghost" aria-pressed={tab === 'bindings'} onClick={() => setTab('bindings')}>
          输入输出
        </Button>
        <Button size="sm" variant="ghost" aria-pressed={tab === 'strategy'} onClick={() => setTab('strategy')}>
          运行策略
        </Button>
        <ActionButton
          label="节点测试"
          tooltip="输入测试数据，单独运行此节点"
          size="sm"
          variant="ghost"
          aria-pressed={tab === 'test'}
          onClick={() => setTab('test')}
        >
          <FlaskConical aria-hidden />
          测试
        </ActionButton>
      </div>
      <div className="graph-fields">
        {tab === 'bindings' && <NodeData doc={doc} node={node} change={(bindings) => patch({ bindings })} />}
        {tab === 'config' && (
          <>
            {!definition?.available &&
              (definition ? (
                <EnableNode item={definition} />
              ) : (
                <p className="graph-error">找不到此节点的定义。</p>
              ))}
            {node.type === 'browser-script' ? (
              <BrowserScriptSettings
                node={node}
                patch={patch}
                canLeave={props.canLeave !== false}
                onEditInputs={() => setTab('bindings')}
              />
            ) : (
              <ConfigFields {...props} />
            )}
            <FieldRow title="说明">
              <Textarea
                aria-label="节点说明"
                value={node.description || ''}
                onChange={(e) => patch({ description: e.target.value })}
              />
            </FieldRow>
            {node.type === 'subworkflow' &&
              typeof node.config.workflowId === 'string' &&
              node.config.workflowId && (
                <ActionButton
                  label="打开子流程"
                  tooltip="在新标签页检查子流程"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    window.open(
                      new URL('./' + encodeURIComponent(node.config.workflowId as string), location.href),
                      '_blank',
                      'noopener',
                    )
                  }
                >
                  <ExternalLink aria-hidden />
                  打开子流程
                </ActionButton>
              )}
          </>
        )}
        {tab === 'strategy' && (
          <>
            <FieldRow title="超时（ms）">
              <Input
                aria-label="超时（ms）"
                type="number"
                min={1}
                max={3600000}
                value={node.timeoutMs}
                onChange={(e) => patch({ timeoutMs: Number(e.target.value) })}
              />
            </FieldRow>
            <FieldRow title="最大尝试">
              <Input
                aria-label="最大尝试"
                type="number"
                min={1}
                max={20}
                value={node.retry.maxAttempts}
                onChange={(e) => patch({ retry: { ...node.retry, maxAttempts: Number(e.target.value) } })}
              />
            </FieldRow>
            <FieldRow title="重试间隔（ms）">
              <Input
                aria-label="重试间隔（ms）"
                type="number"
                min={0}
                max={300000}
                value={node.retry.delayMs}
                onChange={(e) => patch({ retry: { ...node.retry, delayMs: Number(e.target.value) } })}
              />
            </FieldRow>
            <FieldRow title="退避策略">
              <Choice
                title="退避策略"
                value={node.retry.backoff}
                options={[
                  ['fixed', '固定间隔'],
                  ['exponential', '指数退避'],
                ]}
                set={(value) => patch({ retry: { ...node.retry, backoff: value as 'fixed' | 'exponential' } })}
              />
            </FieldRow>
            <FieldRow title="失败策略">
              <Choice
                title="失败策略"
                value={node.onError}
                options={[
                  ['fail', '终止执行'],
                  ['continue', '继续执行'],
                  ['error-branch', '进入错误分支'],
                ]}
                set={(value) => patch({ onError: value as WorkflowNode['onError'] })}
              />
            </FieldRow>
            <p className="text-xs text-muted-foreground">
              风险等级 · {{ low: '低', medium: '中', high: '高' }[definition?.risk ?? node.risk]}
            </p>
          </>
        )}
        {tab === 'test' && (
          <TestNode
            variables={doc.meta.settings.variables}
            node={node}
            disabled={
              !definition?.available || Object.keys(doc.fields).some((key) => key.startsWith(node.id + '/'))
            }
          />
        )}
      </div>
    </>
  )
}
