import { useId, useLayoutEffect, useRef, useState } from 'react'
import { Copy, Globe, PackagePlus, RefreshCw, Workflow } from 'lucide-react'
import { toast } from 'sonner'
import { api, post } from '@/lib/api'
import { useApiData } from '@/hooks/use-api'
import { ActionButton } from './action-button'
import { ChoiceSelect } from './choice-select'
import { AgentIcon, HelpTip } from './context-help'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
import './managed-skills.css'

type TargetId = 'dsh' | 'claude' | 'codex'
type Source = { kind: 'workflow' | 'browser'; id: string; version?: number }
type Item = Required<Source> & {
  name: string
  missing?: boolean
  dependent?: boolean
  restricted?: boolean
  targets: Partial<Record<TargetId, { version: number; command: string; stale?: boolean }>>
}
type Target = { id: TargetId; name: string; available: boolean; reason?: string }
type Scope = { id: string; name: string; path?: string }
type Catalog = { items: Item[]; targets: Target[]; scope?: string; scopes?: Scope[] }
type Result = { target: TargetId; ok: boolean; message: string }
type Change = 'install' | 'remove'
const path = '/skills/managed'
const labels = { workflow: '工作流', browser: '浏览器脚本' }
const filters = { all: '全部', ...labels, installed: '已安装' }
const key = (item: Source) => item.kind + ':' + item.id
const installed = (item: Item) => Object.keys(item.targets).length > 0
const canInstall = (item: Item) => !item.dependent && !item.missing && !item.restricted
const selectable = (item: Item) => canInstall(item) || installed(item)

async function copyCommand(value: string) {
  try {
    await navigator.clipboard.writeText(value)
    toast.success('已复制调用命令')
  } catch {
    toast.error('无法访问剪贴板，请选中命令后手动复制')
  }
}

function SkillRow({
  item,
  targets,
  checked,
  toggle,
}: {
  item: Item
  targets: Target[]
  checked: boolean
  toggle: () => void
}) {
  const Icon = item.kind === 'workflow' ? Workflow : Globe
  return (
    <li className="managed-skill-row" data-checked={checked}>
      <label>
        <input
          type="checkbox"
          aria-label={'选择' + labels[item.kind] + ' ' + item.name}
          disabled={!checked && !selectable(item)}
          checked={checked}
          onChange={toggle}
        />
        <Icon size={16} aria-hidden />
        <span className="min-w-0">
          <span className="font-medium">{item.name}</span>
          <small>
            {labels[item.kind]}
            {!item.missing && ' · v' + item.version}
          </small>
          {item.missing ? (
            <small className="managed-warning">源文件已删除，仅可移除</small>
          ) : item.restricted ? (
            <small className="managed-warning">包含敏感输入，请在工作流中绑定参数后安装该工作流</small>
          ) : (
            item.dependent && <small className="managed-warning">依赖上游页面，需设置起始 URL 才能独立安装</small>
          )}
        </span>
      </label>
      {targets.map(({ id, name }) => {
        const entry = item.targets[id]
        if (!entry) return null
        return (
          <div className="managed-command" key={id}>
            <span>
              <AgentIcon agent={id} size={15} /> {name} · v{entry.version}
              {canInstall(item) && (entry.stale || entry.version !== item.version) && (
                <span className="managed-warning">
                  {entry.version === item.version ? ' 依赖已变更，待更新' : ' 待更新'}
                </span>
              )}
            </span>
            <code>{entry.command}</code>
            <ActionButton
              variant="ghost"
              size="icon-sm"
              label={'复制 ' + item.name + ' 的 ' + name + ' 命令'}
              tooltip={'复制 ' + name + ' 调用命令'}
              onClick={() => void copyCommand(entry.command)}
            >
              <Copy aria-hidden />
            </ActionButton>
          </div>
        )
      })}
    </li>
  )
}

function ScopePicker({
  scopes,
  scope,
  disabled,
  change,
}: {
  scopes: Scope[]
  scope: string
  disabled: boolean
  change: (id: string) => void
}) {
  const projects = scopes.filter((item) => item.id !== 'user' && item.path)
  const project = projects.find((item) => item.id === scope)
  const user = scope === 'user'
  return (
    <div className="managed-scope" role="group" aria-label="安装范围">
      <div className="managed-scope-row">
        <div className="managed-switch">
          <Button
            size="sm"
            variant={user ? 'secondary' : 'ghost'}
            aria-pressed={user}
            disabled={disabled}
            onClick={() => {
              if (!user) change('user')
            }}
          >
            当前用户
          </Button>
          <Button
            size="sm"
            variant={user ? 'ghost' : 'secondary'}
            aria-pressed={!user}
            disabled={disabled}
            onClick={() => {
              if (user) change('')
            }}
          >
            指定项目
          </Button>
        </div>
        {user ? (
          <p className="managed-help">当前用户在各项目均可调用。安装范围不改变工作流的执行工作区。</p>
        ) : !projects.length ? (
          <p className="managed-help">没有带本机路径的 DSH 工作区。请先在 DSH 打开项目目录，再重新打开此面板。</p>
        ) : (
          <ChoiceSelect
            aria-label="选择 DSH 工作区"
            data-tip="选择要写入 Skill 的本机项目目录"
            value={scope}
            onValueChange={change}
            disabled={disabled}
            placeholder="选择 DSH 工作区"
          >
            {projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name + ' · ' + item.path}
              </option>
            ))}
          </ChoiceSelect>
        )}
      </div>
      {!user && !!projects.length && (
        <p className="managed-help">
          {project && <span className="managed-path">{project.path}</span>}
          仅在此项目中可用，不改变执行工作区。请从可信项目的根目录打开客户端，勿将生成的 Skill 文件提交到 Git。
        </p>
      )}
    </div>
  )
}

export function ManagedSkillsDialog({
  initial,
  close,
  triggerId,
}: {
  initial: Source[]
  close: () => void
  triggerId: string
}) {
  const [scope, setScope] = useState('user')
  const [choosingProject, setChoosingProject] = useState(false)
  const {
    data: catalog,
    loading,
    error,
    refresh,
    setData,
  } = useApiData(
    async () => ({
      ...(await api<Catalog>(scope === 'user' ? path : path + '?scope=' + encodeURIComponent(scope))),
      requestedScope: scope,
    }),
    [scope],
  )
  // A previous scope stays available for navigation only, never for writes.
  const data = !choosingProject && catalog?.requestedScope === scope ? catalog : null
  const projectGone =
    data &&
    ((data.scope ?? 'user') !== scope ||
      (scope !== 'user' && !data.scopes?.some((item) => item.id === scope && item.path)))
  const list = useRef<HTMLUListElement>(null)
  const [selected, setSelected] = useState(() => new Set(initial.map(key)))
  const [clients, setClients] = useState<TargetId[]>([])
  const [filter, setFilter] = useState<keyof typeof filters>('all')
  const [query, setQuery] = useState('')
  const [alias, setAlias] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState<Change>()
  const [failure, setFailure] = useState('')
  const [results, setResults] = useState<Result[]>([])
  const [pinned, setPinned] = useState(() => new Set(initial.map(key)))
  const items = data?.items ?? []
  const chosen = items.filter((item) => selected.has(key(item)))
  const versions = new Map(chosen.map((item) => [key(item), item.version]))
  const clientsChosen = data?.targets.filter((target) => target.available && clients.includes(target.id)) ?? []
  const stale = initial.some(
    (source) =>
      selected.has(key(source)) && source.version !== undefined && versions.get(key(source)) !== source.version,
  )
  const search = query.trim().toLowerCase()
  const visible = items
    .filter((item) => {
      if (filter === 'installed' ? !installed(item) : filter !== 'all' && item.kind !== filter) return false
      return (
        !search ||
        [item.name, ...Object.values(item.targets).map((entry) => entry.command)].some((text) =>
          text.toLowerCase().includes(search),
        )
      )
    })
    .sort((a, b) => Number(pinned.has(key(b))) - Number(pinned.has(key(a))))
  const eligible = visible.filter(selectable)
  const allChecked = eligible.length > 0 && eligible.every((item) => selected.has(key(item)))
  const hidden = selected.size - visible.filter((item) => selected.has(key(item))).length
  const commands = chosen.flatMap((item) =>
    clientsChosen.flatMap(({ id, name }) => {
      const command = item.targets[id]?.command
      return command ? [name + ' · ' + command] : []
    }),
  )
  const invalidAlias = !!alias && (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(alias) || alias.length > 50)
  const selectionError =
    selected.size > 500
      ? '每次最多可选择 500 项，请缩小选择范围。'
      : stale || selected.size !== chosen.length
        ? '选择的版本已变化，请刷新页面后再试。'
        : ''
  const blocked =
    selectionError ||
    (chosen.some((item) => !canInstall(item))
      ? '包含无法独立安装的项目，请取消选择后再安装。'
      : invalidAlias
        ? '别名最多 50 个字符，可用小写英文字母、数字及单个连接符。'
        : '')
  const action = !commands.length
    ? '安装 Skill'
    : commands.length === chosen.length * clientsChosen.length
      ? '更新 Skill'
      : '安装或更新 Skill'

  function resetFeedback() {
    setConfirm(false)
    setFailure('')
    setResults([])
  }

  function select(next: Set<string>) {
    setSelected(next)
    setAlias('')
    resetFeedback()
  }

  function switchScope(id: string) {
    if (busy) return
    setChoosingProject(!id)
    if (id) setScope(id)
    setClients([])
    setQuery('')
    setFilter('all')
    const original = new Set(initial.map(key))
    setPinned(original)
    select(original)
  }

  useLayoutEffect(() => {
    if (!results.some((result) => result.ok) || !list.current) return
    list.current.scrollTop = 0
    const row = list.current.querySelector<HTMLElement>('li[data-checked="true"]')
    if (row) {
      const target = row.offsetHeight <= list.current.clientHeight ? row : row.querySelector('.managed-command')
      target?.scrollIntoView({ block: 'nearest' })
    }
  }, [results])

  async function save(change: Change) {
    if (!data || projectGone || busy || !chosen.length || !clientsChosen.length || selectionError) return
    if (change === 'install' ? blocked : !confirm || !commands.length) return
    setBusy(change)
    setFailure('')
    setResults([])
    try {
      const response = await post<Catalog & { results: Result[] }>(path, {
        scope,
        action: change,
        items: chosen.map(({ kind, id, version }) => ({
          kind,
          id,
          version,
          ...(change === 'install' && alias && chosen.length === 1 ? { alias } : {}),
        })),
        targets: clientsChosen
          .filter(({ id }) => change === 'install' || chosen.some((item) => item.targets[id]))
          .map((target) => target.id),
      })
      setData({ ...response, scopes: response.scopes ?? data.scopes, requestedScope: scope })
      if (change === 'install' && response.results.some((result) => result.ok)) {
        setPinned(selected)
        setFilter('all')
        setQuery('')
      }
      setResults(response.results)
      setSelected(new Set(response.items.filter((item) => selectable(item) && selected.has(key(item))).map(key)))
      if (response.results.every((result) => result.ok)) setAlias('')
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : '修改失败，请重试')
    } finally {
      setBusy(undefined)
      setConfirm(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <DialogContent
        className="managed-skills grid-cols-1 sm:max-w-3xl"
        showCloseButton={!busy}
        onCloseAutoFocus={(event) => {
          const trigger = document.getElementById(triggerId)
          if (trigger) {
            event.preventDefault()
            trigger.focus()
          }
        }}
      >
        <DialogHeader className="text-left pr-5">
          <div className="flex items-center gap-1">
            <DialogTitle>管理本机 Skill</DialogTitle>
            <HelpTip
              label="命令与调用说明"
              text="Claude Code 可用中文名，DSH 和 Codex 默认转为拼音。仅安装已保存版本，修改后需再次更新。安装后重新加载客户端，调用时请保持本机工作台运行并允许执行命令行。"
            />
          </div>
          <DialogDescription>安装会写入本机文件。助手可运行工作流并读取结果，请仅安装可信内容。</DialogDescription>
        </DialogHeader>
        {catalog && (
          <ScopePicker
            scopes={catalog.scopes ?? []}
            scope={choosingProject ? '' : scope}
            disabled={!!busy}
            change={switchScope}
          />
        )}
        {choosingProject ? null : loading ? (
          <p role="status">正在读取本机 Skill…</p>
        ) : error ? (
          <div role="alert">
            <p>{error.message}</p>
            <Button variant="outline" size="sm" onClick={() => void refresh()}>
              重新加载
            </Button>
          </div>
        ) : projectGone ? (
          <p role="alert" className="managed-error">
            该目录已不在 DSH 工作区中，请重新选择项目。
          </p>
        ) : !data?.items.length && !data?.targets.some((target) => target.available) ? (
          <p role="status">{data?.targets[0]?.reason || '请从本机 DSH 工作台管理 Skill。'}</p>
        ) : (
          data && (
            <>
              <div className="managed-content">
                <fieldset disabled={!!busy} className="managed-picker">
                  <div className="managed-filters">
                    <Input
                      type="search"
                      placeholder="搜索名称或调用命令"
                      aria-label="搜索名称或调用命令"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                    <div className="flex flex-wrap gap-1">
                      {(Object.keys(filters) as (keyof typeof filters)[]).map((id) => (
                        <Button
                          key={id}
                          size="sm"
                          variant={filter === id ? 'secondary' : 'ghost'}
                          aria-pressed={filter === id}
                          onClick={() => setFilter(id)}
                        >
                          {filters[id]}
                        </Button>
                      ))}
                    </div>
                  </div>
                  <div className="managed-list" role="group" aria-label="选择要管理的 Skill">
                    <div className="managed-selection">
                      <label>
                        <input
                          type="checkbox"
                          checked={allChecked}
                          disabled={!eligible.length}
                          onChange={() => {
                            const next = new Set(selected)
                            for (const item of eligible) {
                              if (allChecked) next.delete(key(item))
                              else next.add(key(item))
                            }
                            select(next)
                          }}
                        />
                        全选当前结果
                      </label>
                      <span>
                        已选 {selected.size} 项{hidden > 0 && '（含筛选外 ' + hidden + ' 项）'}
                      </span>
                      {selected.size > 0 && (
                        <Button size="sm" variant="ghost" onClick={() => select(new Set())}>
                          清空
                        </Button>
                      )}
                    </div>
                    <ul ref={list}>
                      {visible.map((item) => (
                        <SkillRow
                          key={key(item)}
                          item={item}
                          targets={data.targets}
                          checked={selected.has(key(item))}
                          toggle={() => {
                            const next = new Set(selected)
                            if (!next.delete(key(item))) next.add(key(item))
                            select(next)
                          }}
                        />
                      ))}
                      {!visible.length && (
                        <li className="text-center text-muted-foreground p-6">
                          {items.length ? '未找到匹配项' : '保存工作流或浏览器脚本后即可安装'}
                        </li>
                      )}
                    </ul>
                  </div>
                  <div className="managed-targets" role="group" aria-label="选择客户端">
                    {data.targets.map((target) => (
                      <label key={target.id} data-checked={clients.includes(target.id) && target.available}>
                        <input
                          type="checkbox"
                          aria-label={'安装到 ' + target.name}
                          disabled={!target.available}
                          checked={clients.includes(target.id) && target.available}
                          onChange={(e) => {
                            setClients(
                              e.target.checked
                                ? [...clients, target.id]
                                : clients.filter((id) => id !== target.id),
                            )
                            resetFeedback()
                          }}
                        />
                        <span>
                          <AgentIcon agent={target.id} /> {target.name}
                          {!target.available && <small>{target.reason || '暂不可用'}</small>}
                        </span>
                      </label>
                    ))}
                  </div>
                  {chosen.length === 1 && canInstall(chosen[0]) && (
                    <label className="managed-alias">
                      命令别名
                      <Input
                        value={alias}
                        aria-invalid={invalidAlias}
                        placeholder={installed(chosen[0]) ? '可选，留空保留现有命令' : '可选，留空自动命名'}
                        onChange={(e) => {
                          setAlias(e.target.value)
                          resetFeedback()
                        }}
                      />
                    </label>
                  )}
                </fieldset>
              </div>
              {blocked && (
                <p className="managed-warning" role="alert">
                  {blocked}
                </p>
              )}
              {results.length > 0 && (
                <div role="status" className="managed-results">
                  {results.map((result) => (
                    <p key={result.target} className={result.ok ? '' : 'managed-error'}>
                      {data.targets.find((t) => t.id === result.target)?.name} · {result.message}
                    </p>
                  ))}
                </div>
              )}
              {failure && (
                <p className="managed-error" role="alert">
                  {failure}
                </p>
              )}
              {confirm && (
                <div role="alert" className="managed-remove">
                  <p>确认移除以下 {commands.length} 个命令？原工作流和浏览器脚本会保留。</p>
                  <ul>
                    {commands.map((command) => (
                      <li key={command}>{command}</li>
                    ))}
                  </ul>
                </div>
              )}
              <DialogFooter>
                {confirm ? (
                  <>
                    <Button variant="outline" disabled={!!busy} onClick={() => setConfirm(false)}>
                      取消
                    </Button>
                    <Button
                      variant="destructive"
                      disabled={!!busy || !!selectionError || !commands.length}
                      onClick={() => void save('remove')}
                    >
                      {busy ? '正在移除…' : '确认移除'}
                    </Button>
                  </>
                ) : (
                  <>
                    {commands.length > 0 && (
                      <Button
                        className="sm:mr-auto"
                        variant="outline"
                        disabled={!!busy || !!selectionError}
                        onClick={() => {
                          resetFeedback()
                          setConfirm(true)
                        }}
                      >
                        移除 Skill
                      </Button>
                    )}
                    <Button variant="outline" disabled={!!busy} onClick={close}>
                      完成
                    </Button>
                    <ActionButton
                      label={action}
                      tooltip={
                        blocked ||
                        (!chosen.length || !clientsChosen.length
                          ? '请选择项目和客户端'
                          : '将已选版本安装到所选客户端')
                      }
                      loading={busy === 'install'}
                      disabled={!!busy || !!blocked || !chosen.length || !clientsChosen.length}
                      onClick={() => void save('install')}
                    >
                      {commands.length ? <RefreshCw aria-hidden /> : <PackagePlus aria-hidden />}
                      {action}
                    </ActionButton>
                  </>
                )}
              </DialogFooter>
            </>
          )
        )}
      </DialogContent>
    </Dialog>
  )
}

export function ManagedSkillsButton({
  initial = [],
  blocked,
  mode = 'canvas',
}: {
  initial?: Source[]
  blocked?: string
  mode?: 'canvas' | 'batch' | 'settings'
}) {
  const triggerId = useId()
  const [snapshot, setSnapshot] = useState<Source[]>()
  const label = mode === 'batch' ? '批量安装 Skill' : mode === 'settings' ? '管理本机 Skill' : '安装 Skill'
  return (
    <>
      <ActionButton
        id={triggerId}
        label={label}
        tooltip={blocked || '管理 DSH、Claude Code 和 Codex 的本机 Skill'}
        variant={mode === 'canvas' ? 'ghost' : 'outline'}
        size="sm"
        aria-haspopup="dialog"
        aria-disabled={!!blocked}
        className="managed-open aria-disabled:opacity-50"
        onClick={() => (blocked ? toast.info(blocked) : setSnapshot(initial))}
      >
        <PackagePlus aria-hidden />
        <span className={mode === 'canvas' ? 'graph-word' : undefined}>{label}</span>
      </ActionButton>
      {snapshot && (
        <ManagedSkillsDialog initial={snapshot} triggerId={triggerId} close={() => setSnapshot(undefined)} />
      )}
    </>
  )
}
