import { HelpTip } from '@/components/context-help'
import { ChoiceSelect } from '@/components/choice-select'
import { lazy, Suspense, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import {
  Activity,
  ClipboardCopy,
  Download,
  Ellipsis,
  FolderInput,
  GitBranch,
  History,
  PackageOpen,
  PackagePlus,
  Play,
  Plus,
  Power,
  Square,
  Star,
  Trash2,
  Upload,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { StatusBadge } from '@/components/status-badge'
import { Confirmation, Pager } from '@/components/collection'
import { SkillExportDialog } from '@/components/skill-export'
import { ManagedSkillsButton, ManagedSkillsDialog } from '@/components/managed-skills'
import { EmptyState, ErrorState, PageLoading } from '@/components/page-state'
import { batchAction, api, apiPage, apiAll, post } from '@/lib/api'
import { emptyDefinition, formatDate } from '@/lib/format'
import { clearWorkspaceBinding, exportDefinition } from '@/lib/workflow'
import { useApiData, useLive } from '@/hooks/use-api'
import type { WorkflowRecord, WorkflowRun } from '@/lib/types'
import { FolderDialog, FolderTree, type FolderEdit, type FolderItem } from './library/Folders'
import { ImportDialog } from './library/Transfer'
import { label, exportFiles, readUploads, type ImportData } from './library/files'
import { draftKey, putDraft } from './workbench/editor'

const RunDialog = lazy(() => import('./workbench/RunDialog').then((m) => ({ default: m.RunDialog })))
type Modal = { kind: 'run' | 'remove' | 'toggle' | 'stop' | 'skill' | 'manage'; record: WorkflowRecord }
type Impact = { versions: number; runs: number; schedules: number; references: { id: string; name: string }[] }
const pageSize = 15

function Action({ modal, close, refresh }: { modal: Modal; close: () => void; refresh: () => void }) {
  const { kind, record: w } = modal
  const url = '/workflows/' + w.id
  const navigate = useNavigate()
  const impact = useApiData<Impact | null>(() =>
    kind === 'remove' ? api(url + '/impact') : Promise.resolve(null),
  )
  const runs = useApiData<WorkflowRun[]>(() =>
    kind === 'stop' ? apiAll('/runs?active=true&workflowId=' + w.id) : Promise.resolve([]),
  )
  const label = w.definition.name + ' · v' + w.version
  if (kind === 'manage')
    return (
      <ManagedSkillsDialog
        initial={[{ kind: 'workflow', id: w.id, version: w.version }]}
        triggerId={'workflow-menu-' + w.id}
        close={close}
      />
    )
  if (kind === 'skill')
    return <SkillExportDialog source={{ workflow: w }} triggerId={'workflow-menu-' + w.id} close={close} />
  if (kind === 'run')
    return (
      <Suspense fallback={<PageLoading rows={1} />}>
        <RunDialog
          definition={w.definition}
          version={w.version}
          dirty={false}
          close={close}
          run={async (input) => {
            const run = await post<WorkflowRun>(url + '/run', { ...input, expectedVersion: w.version })
            navigate('/executions/' + run.id)
          }}
          locate={() => navigate('/designer/' + w.id)}
        />
      </Suspense>
    )
  if (kind === 'toggle')
    return (
      <Confirmation
        title={w.enabled ? '停用自动触发？' : '启用自动触发？'}
        description={label}
        confirm={w.enabled ? '停用' : '确认启用'}
        close={close}
        act={async () => {
          await post(url + '/activation', { enabled: !w.enabled, expectedVersion: w.version, confirmRisk: true })
          refresh()
          toast.success(w.enabled ? '已停用' : '已启用')
        }}
      >
        <p>
          {w.enabled
            ? '将停止接收自动触发事件。正在执行的任务不受影响。'
            : '启用后，已配置的自动触发器可直接开始执行。修改工作流后需要重新启用。'}
        </p>
        {!w.enabled && !!w.risks?.length && (
          <p className="notice">请确认以下操作可自动执行。{w.risks.join('、')}</p>
        )}
      </Confirmation>
    )
  if (kind === 'stop')
    return (
      <Confirmation
        title="停止全部进行中的执行？"
        description={label}
        danger
        confirm="确认停止"
        close={close}
        disabled={!runs.data?.length}
        act={async () => {
          const r = await batchAction(
            'cancel',
            runs.data!.map((item) => item.id),
          )
          refresh()
          if (r.errors.length)
            throw new Error(
              '停止 ' + r.succeeded + ' 项，失败 ' + r.errors.length + ' 项。' + r.errors.slice(0, 5).join('，'),
            )
          toast.success('已停止 ' + r.succeeded + ' 项执行')
        }}
      >
        <p>
          {runs.error?.message ??
            (runs.data
              ? '将取消该工作流的 ' + runs.data.length + ' 项活动任务，包括等待中和排队中的任务。'
              : '正在核对执行记录…')}
        </p>
      </Confirmation>
    )
  const info = impact.data
  return (
    <Confirmation
      title="删除工作流？"
      description={label}
      confirm="永久删除"
      close={close}
      disabled={!info || !!info.references.length}
      danger
      act={async () => {
        await api(url + '?expectedVersion=' + w.version, { method: 'DELETE' })
        refresh()
        toast.success('已删除工作流')
      }}
    >
      {info ? (
        <>
          <p className="notice problem">
            同时删除 {info.versions} 个版本、{info.runs} 条执行记录及日志、{info.schedules}{' '}
            个计划。此操作无法撤销。
          </p>
          {!!info.references.length && (
            <p>请先解除以下工作流的引用。{info.references.map((item) => item.name).join('、')}</p>
          )}
          <Button variant="outline" onClick={() => exportDefinition(w.definition, w.version)}>
            <Download />
            导出当前版本
          </Button>
        </>
      ) : (
        (impact.error?.message ?? '正在检查关联数据…')
      )}
    </Confirmation>
  )
}

export default function WorkflowLibrary() {
  const [page, setPage] = useState(1)
  const [filters, setFilters] = useState({
    search: '',
    category: '',
    tags: '',
    favorite: '',
    sort: 'updatedAt',
    order: 'desc',
  })
  const [modal, setModal] = useState<Modal>()
  const [selected, setSelected] = useState<string[]>([])
  const folders = useApiData<FolderItem[]>(() => api('/library/folders'))
  useLive(folders.refresh)
  const [edit, setEdit] = useState<FolderEdit>()
  const [upload, setUpload] = useState<ImportData & { target: string }>()
  const uploadPath = useRef('')
  const file = useRef<HTMLInputElement>(null)
  const navigate = useNavigate()
  const query = new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString()
  const list = useApiData(
    () => apiPage<WorkflowRecord>('/workflows?recursive=true&' + query, page, pageSize),
    [query, page],
  )
  useLive(list.refresh)
  const items = list.data?.items ?? []
  const total = list.data?.total ?? 0
  const patch = (key: keyof typeof filters, value: string) => {
    setFilters((old) => ({ ...old, [key]: value }))
    setPage(1)
  }
  const refresh = () => {
    void list.refresh(true)
    void folders.refresh(true)
  }
  const showFolder = (path: string) => {
    setFilters((old) => ({ ...old, category: path, search: '', tags: '', favorite: '' }))
    setPage(1)
  }
  const done = (path: string) => {
    showFolder(path)
    setSelected([])
    refresh()
  }
  async function change(w: WorkflowRecord, copy = false) {
    try {
      const definition = {
        ...w.definition,
        ...(copy
          ? { name: w.definition.name.slice(0, 154) + ' 副本', favorite: false }
          : { favorite: !w.definition.favorite }),
      }
      await post(
        copy ? '/workflows' : '/workflows/' + w.id,
        copy ? { definition } : { definition, expectedVersion: w.version },
        copy ? 'POST' : 'PATCH',
      )
      toast.success(copy ? '已复制为未启用的工作流' : '已更新收藏')
      refresh()
    } catch (e) {
      toast.error((e as Error).message)
    }
  }
  function pickFiles(path: string) {
    uploadPath.current = path
    file.current?.click()
  }
  function newDraft(definition = emptyDefinition(), path = filters.category) {
    const id = crypto.randomUUID()
    putDraft(draftKey('new:' + id), { ...definition, category: path || definition.category }, 0)
    navigate('/designer/new?draft=' + id)
  }
  async function importDraft(files: File[]) {
    try {
      const data = await readUploads(files)
      const first = data.files[0]
      if (data.files.length === 1 && first && !('format' in first)) {
        newDraft(clearWorkspaceBinding(first), uploadPath.current)
        toast.success('已导入为独立草稿，检查配置后再保存')
      } else setUpload({ ...data, target: uploadPath.current })
    } catch (e) {
      toast.error('导入失败 · ' + (e as Error).message)
    }
  }
  const all = items.length > 0 && items.every((w) => selected.includes(w.id))
  return (
    <div className="studio-page">
      <div className="page-heading">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <h1>工作流库</h1>
          <HelpTip
            label="工作流库说明"
            text="按目录管理工作流，子目录会一起显示。可同时导入多个 JSON 或整个目录包。"
          />
          {filters.category && (
            <span className="text-xs text-muted-foreground break-all">
              当前目录 · {label(filters.category)}（含子目录）
            </span>
          )}
        </div>
        <div className="toolbar">
          <input
            ref={file}
            type="file"
            multiple
            hidden
            accept=".json,application/json"
            aria-label="导入工作流文件"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              if (files.length) void importDraft(files)
              e.target.value = ''
            }}
          />
          <Button
            variant="outline"
            onClick={() => pickFiles(filters.category)}
            data-tip="可多选 JSON 或导入含依赖的目录包"
          >
            <Upload />
            导入
          </Button>
          <Button
            variant="outline"
            data-tip="导出当前目录及全部子目录，自动包含关联工作流和脚本"
            onClick={() => void exportFiles({ folder: filters.category }, label(filters.category))}
          >
            <Download />
            {filters.category ? '导出目录' : '导出全部'}
          </Button>
          <Button
            asChild
            data-tip={filters.category ? '在「' + label(filters.category) + '」中新建工作流' : '新建空白工作流'}
          >
            <Link
              to="/designer/new"
              onClick={(e) => {
                if (filters.category && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
                  e.preventDefault()
                  newDraft()
                }
              }}
            >
              <Plus />
              新建工作流
            </Link>
          </Button>
        </div>
      </div>
      <div className="library-layout">
        {folders.error ? (
          <ErrorState message={folders.error.message} retry={() => void folders.refresh()} />
        ) : (
          <FolderTree
            items={folders.data ?? []}
            current={filters.category}
            choose={showFolder}
            edit={setEdit}
            upload={pickFiles}
            download={(path) => void exportFiles({ folder: path }, label(path))}
          />
        )}
        <section className="panel library-list">
          <div className="toolbar filters">
            <Input
              type="search"
              value={filters.search}
              aria-label="搜索工作流"
              placeholder="搜索名称、描述或标签"
              onChange={(e) => patch('search', e.target.value)}
            />
            <Input
              className="w-28"
              value={filters.tags}
              placeholder="标签"
              aria-label="筛选标签"
              onChange={(e) => patch('tags', e.target.value)}
            />
            <ChoiceSelect
              aria-label="排序方式"
              value={filters.sort}
              onValueChange={(nextValue) => patch('sort', nextValue)}
            >
              <option value="updatedAt">更新时间</option>
              <option value="createdAt">创建时间</option>
              <option value="name">名称</option>
              <option value="runCount">运行次数</option>
              <option value="lastRunAt">最近运行</option>
            </ChoiceSelect>
            <Button variant="outline" onClick={() => patch('order', filters.order === 'asc' ? 'desc' : 'asc')}>
              {filters.order === 'asc' ? '升序' : '降序'}
            </Button>
            <Button
              aria-pressed={!!filters.favorite}
              variant={filters.favorite ? 'secondary' : 'outline'}
              onClick={() => patch('favorite', filters.favorite ? '' : 'true')}
              data-tip="只显示已收藏的工作流"
            >
              <Star className={filters.favorite ? 'fill-current' : ''} />
              收藏
            </Button>
          </div>
          {selected.length > 0 && (
            <div className="toolbar px-4 py-3 bg-secondary">
              <span>已选 {selected.length} 个</span>
              <Button size="sm" onClick={() => navigate('/executions', { state: { batch: selected } })}>
                <Play />
                批量运行
              </Button>
              <Button
                size="sm"
                variant="outline"
                data-tip="导出所有已选工作流和依赖，包括其他页的选择"
                onClick={() => void exportFiles({ workflowIds: selected }, '工作流合集')}
              >
                <Download />
                批量导出
              </Button>
              <ManagedSkillsButton
                mode="batch"
                initial={selected.map((id) => ({
                  kind: 'workflow',
                  id,
                  version: items.find((record) => record.id === id)?.version,
                }))}
              />
              <Button
                size="sm"
                variant="outline"
                data-tip="将所选工作流移动至其他目录"
                onClick={() => setEdit({ action: 'move', path: filters.category, workflowIds: selected })}
              >
                <FolderInput />
                移动到目录
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setSelected([])}>
                清空选择
              </Button>
            </div>
          )}
          {list.error ? (
            <ErrorState message={list.error.message} retry={refresh} />
          ) : list.loading ? (
            <PageLoading />
          ) : !items.length ? (
            <EmptyState
              title={total ? '此页暂无记录' : '未找到工作流'}
              description="可更改筛选条件，或从空白画布创建工作流。"
              action={page > 1 ? <Button onClick={() => setPage(1)}>回到第一页</Button> : undefined}
            />
          ) : (
            <>
              <div className="studio-table header">
                <input
                  type="checkbox"
                  aria-label="选择本页所有工作流"
                  checked={all}
                  onChange={() =>
                    setSelected([
                      ...selected.filter((id) => !items.some((w) => w.id === id)),
                      ...(all ? [] : items.map((w) => w.id)),
                    ])
                  }
                />
                <span>工作流</span>
                <span className="hide-mid">最近运行</span>
                <span className="hide-small">自动触发</span>
                <span className="text-right">操作</span>
              </div>
              {items.map((w) => {
                const def = w.definition
                const auto = def.nodes.some((n) =>
                  /^(interval|schedule|webhook|file|event)(-trigger)?$/.test(n.type),
                )
                const open = (kind: Modal['kind']) => setModal({ kind, record: w })
                return (
                  <div className="studio-table" key={w.id}>
                    <input
                      type="checkbox"
                      aria-label={'选择 ' + def.name}
                      checked={selected.includes(w.id)}
                      onChange={(e) =>
                        setSelected(e.target.checked ? [...selected, w.id] : selected.filter((id) => id !== w.id))
                      }
                    />
                    <div className="studio-name">
                      <Link
                        className="studio-name min-w-0"
                        to={'/designer/' + w.id}
                        data-tip={'打开设计器 · ' + def.name}
                      >
                        <span className="control-icon">
                          <GitBranch size={17} />
                        </span>
                        <span className="min-w-0">
                          <strong>{def.name}</strong>
                          <small>
                            v{w.version} · {label(def.category || 'general')} · {def.nodes.length} 个节点{' '}
                            {def.tags.map((t) => ' #' + t)}
                          </small>
                        </span>
                      </Link>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={def.favorite ? '取消收藏' : '收藏工作流'}
                        onClick={() => void change(w)}
                      >
                        <Star className={def.favorite ? 'fill-amber-400 text-amber-500' : ''} />
                      </Button>
                    </div>
                    <div className="hide-mid">
                      <StatusBadge state={w.lastRunStatus} />
                      <span className="muted ml-2">{w.lastRunAt ? formatDate(w.lastRunAt) : ''}</span>
                    </div>
                    <span className={'hide-small muted ' + (w.enabled ? '!text-primary' : '')}>
                      {auto ? (w.enabled ? '已启用' : '未启用') : '手动'}
                    </span>
                    <div className="row-actions">
                      <Button variant="outline" size="sm" onClick={() => open('run')}>
                        <Play />
                        运行
                      </Button>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            id={'workflow-menu-' + w.id}
                            variant="ghost"
                            size="icon-sm"
                            aria-label="更多操作"
                            data-tip={'管理 ' + def.name}
                          >
                            <Ellipsis />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          {auto && (
                            <DropdownMenuItem onSelect={() => open('toggle')}>
                              <Power />
                              {w.enabled ? '停用自动触发' : '启用自动触发'}
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuItem onSelect={() => navigate('/executions?workflowId=' + w.id)}>
                            <Activity />
                            执行记录
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => navigate('/versions?workflowId=' + w.id)}>
                            <History />
                            版本历史
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => void change(w, true)}>
                            <ClipboardCopy />
                            复制工作流
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            data-tip="更改目录，保留版本和自动触发"
                            onSelect={() => setEdit({ action: 'move', path: def.category, workflowIds: [w.id] })}
                          >
                            <FolderInput />
                            移动到目录
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            data-tip="下载 JSON，存在依赖时自动打包子工作流和脚本"
                            onSelect={() => {
                              if (
                                def.nodes.some(
                                  (n) => n.config.workflowId || n.config.scriptId || n.config.credentialId,
                                )
                              )
                                void exportFiles({ workflowIds: [w.id] }, def.name)
                              else exportDefinition(def, w.version)
                            }}
                          >
                            <Download />
                            导出 JSON
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            data-tip="导出当前版本的脚本、参考文件和使用说明"
                            onSelect={() => open('skill')}
                          >
                            <PackageOpen aria-hidden />
                            导出 Skill
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            data-tip="把当前工作流安装为 DSH、Claude Code 或 Codex 的本机 Skill"
                            onSelect={() => open('manage')}
                          >
                            <PackagePlus aria-hidden />
                            安装 Skill
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem onSelect={() => open('stop')}>
                            <Square />
                            停止全部执行
                          </DropdownMenuItem>
                          <DropdownMenuItem variant="destructive" onSelect={() => open('remove')}>
                            <Trash2 />
                            删除工作流
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </div>
                )
              })}
            </>
          )}
          <Pager page={page} size={pageSize} total={total} go={setPage} />
        </section>
      </div>
      {edit && (
        <FolderDialog action={edit} items={folders.data ?? []} done={done} close={() => setEdit(undefined)} />
      )}
      {upload && (
        <ImportDialog
          source={upload}
          folders={folders.data ?? []}
          current={upload.target}
          done={done}
          close={() => setUpload(undefined)}
        />
      )}
      {modal && <Action modal={modal} close={() => setModal(undefined)} refresh={refresh} />}
    </div>
  )
}
