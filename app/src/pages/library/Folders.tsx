import { useMemo, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Download,
  Ellipsis,
  Folder,
  FolderOpen,
  FolderPlus,
  Folders,
  Pencil,
  Trash2,
  Upload,
} from 'lucide-react'
import { toast } from 'sonner'
import { ActionButton } from '@/components/action-button'
import { ChoiceSelect } from '@/components/choice-select'
import { Confirmation } from '@/components/collection'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { api, post } from '@/lib/api'
import { useApiData } from '@/hooks/use-api'
import { label } from './files'
import './folders.css'

export type FolderItem = { path: string; count: number }
export type FolderEdit =
  | { action: 'create' | 'remove' | 'rename'; path: string }
  | { action: 'move'; path: string; workflowIds: string[] }

export function WorkflowFolder({ path, change }: { path: string; change: (value: string) => void }) {
  const list = useApiData<FolderItem[]>(() => api('/library/folders'))
  const [custom, setCustom] = useState(false)
  const paths = [...new Set(['general', ...(list.data?.map((f) => f.path) ?? []), path].filter(Boolean))]
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1">
        <ChoiceSelect
          className="flex-1"
          aria-label="工作流分类"
          value={path}
          onValueChange={(value) => {
            setCustom(false)
            change(value)
          }}
        >
          {paths.map((p) => (
            <option key={p} value={p}>
              {label(p)}
            </option>
          ))}
        </ChoiceSelect>
        <ActionButton
          variant="ghost"
          size="icon-sm"
          label="输入新目录"
          tooltip="输入新路径，使用斜杠分隔子目录"
          onClick={() => setCustom(!custom)}
          aria-expanded={custom}
        >
          <FolderPlus />
        </ActionButton>
      </div>
      {custom && (
        <Input
          aria-label="新目录路径"
          autoFocus
          maxLength={60}
          value={path}
          onChange={(e) => change(e.target.value)}
          placeholder="例如 运营/日报"
        />
      )}
      {list.error && <p className="text-destructive">{list.error.message}</p>}
    </div>
  )
}

export function FolderDialog({
  action,
  items,
  done,
  close,
}: {
  action: FolderEdit
  items: FolderItem[]
  done: (path: string) => void
  close: () => void
}) {
  const { path } = action
  const moving = action.action === 'move'
  const creating = action.action === 'create'
  const removing = action.action === 'remove'
  const [name, setName] = useState(creating ? '' : (path.split('/').at(-1) ?? ''))
  const [parent, setParent] = useState(
    creating ? path : moving ? path || 'general' : path.split('/').slice(0, -1).join('/'),
  )
  const title = moving
    ? '移动到目录'
    : removing
      ? '删除空目录'
      : creating
        ? path
          ? '新建子目录'
          : '新建目录'
        : '重命名或移动目录'
  const target = [parent, name.trim()].filter(Boolean).join('/')
  return (
    <Confirmation
      title={title}
      description={
        moving
          ? '已选择 ' + action.workflowIds.length + ' 个工作流，移动后保留版本、计划和自动触发设置。'
          : creating
            ? '如需同时新建多级目录，用 / 分隔。'
            : removing
              ? '将删除「' + label(path) + '」。只能删除空目录。'
              : '「' + label(path) + '」下的所有工作流和子目录将一起移动。'
      }
      confirm={moving ? '确认移动' : removing ? '确认删除' : creating ? '创建' : '保存修改'}
      danger={removing}
      close={close}
      disabled={
        moving ? !parent : !removing && (!name.trim() || target.length > 60 || (!creating && path === target))
      }
      act={async () => {
        const payload = moving
          ? { ...action, path: parent }
          : creating
            ? { ...action, path: target }
            : removing
              ? action
              : { ...action, target }
        const result = await post<{ path: string }>('/library/folders', payload)
        done(result.path)
        toast.success(removing ? '已删除空目录' : moving ? '已移动工作流' : creating ? '已创建目录' : '已更新目录')
      }}
    >
      {!removing && (
        <>
          <label className="field">
            <span>{moving ? '目标目录' : '上级目录'}</span>
            <ChoiceSelect
              aria-label={moving ? '目标目录' : '上级目录'}
              value={parent}
              onValueChange={setParent}
              searchable
            >
              {!moving && <option value="">根目录</option>}
              {items
                .filter((f) => creating || moving || (f.path !== path && !f.path.startsWith(path + '/')))
                .map((f) => (
                  <option key={f.path} value={f.path}>
                    {label(f.path)}
                  </option>
                ))}
            </ChoiceSelect>
          </label>
          {!moving && (
            <label className="field">
              <span>目录名称</span>
              <Input
                aria-label="目录名称"
                placeholder="例如 销售/每周报表"
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              {target.length > 60 && (
                <small className="text-destructive">含上级目录的完整路径不能超过 60 个字符。</small>
              )}
            </label>
          )}
        </>
      )}
    </Confirmation>
  )
}

type TreeProps = {
  items: FolderItem[]
  current: string
  choose: (path: string) => void
  edit: (action: FolderEdit) => void
  download: (path: string) => void
  upload: (path: string) => void
}
export function FolderTree({ items, current, choose, edit, download, upload }: TreeProps) {
  const [closed, collapse] = useState<string[]>([])
  const [menu, setMenu] = useState<string | null>(null)
  const [visible, show] = useState(true)
  const children = useMemo(() => {
    const map = new Map<string, FolderItem[]>()
    for (const item of items) {
      const parent = item.path.split('/').slice(0, -1).join('/')
      if (!map.has(parent)) map.set(parent, [])
      map.get(parent)!.push(item)
    }
    return map
  }, [items])
  function tree({ path, count }: FolderItem) {
    const list = children.get(path)
    const active = current === path
    const highlighted = (menu ?? current) === path
    const expanded = !closed.includes(path)
    const name = label(path)
    const Arrow = expanded ? ChevronDown : ChevronRight
    const Icon = !path ? Folders : highlighted ? FolderOpen : Folder
    return (
      <li key={path}>
        <div
          className="folder-line"
          data-selected={highlighted}
          data-menu-open={menu === path}
          style={{ paddingLeft: path ? Math.min((path.split('/').length - 1) * 14, 52) : 0 }}
        >
          {list && path ? (
            <button
              type="button"
              className="folder-toggle"
              aria-expanded={expanded}
              onClick={() => collapse(expanded ? [...closed, path] : closed.filter((p) => p !== path))}
              aria-label={(expanded ? '收起' : '展开') + name}
              data-tip={(expanded ? '收起' : '展开') + '子目录'}
            >
              <Arrow />
            </button>
          ) : (
            <span className="folder-spacer" />
          )}
          <button
            type="button"
            className="folder-choose"
            onClick={() => choose(path)}
            aria-current={active ? 'page' : undefined}
            aria-label={path ? '打开目录 ' + name : '全部工作流'}
            data-tip={path ? name + ' · 含子目录共 ' + count + ' 个工作流' : '显示所有目录的工作流'}
          >
            <Icon />
            <span>{path ? name.split('/').at(-1) : '全部工作流'}</span>
            <small>{count}</small>
          </button>
          <DropdownMenu
            open={menu === path}
            onOpenChange={(open) => setMenu((previous) => (open ? path : previous === path ? null : previous))}
          >
            <DropdownMenuTrigger asChild>
              <button
                className="folder-options"
                type="button"
                data-tip={'管理' + (name || '全部目录')}
                aria-label={'目录操作 ' + (name || '全部工作流')}
              >
                <Ellipsis />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem data-tip="在这里创建下级目录" onSelect={() => edit({ action: 'create', path })}>
                <FolderPlus />
                {path ? '新建子目录' : '新建目录'}
              </DropdownMenuItem>
              <DropdownMenuItem data-tip="多选 JSON 或选择工作流包，导入到当前目录" onSelect={() => upload(path)}>
                <Upload />
                {path ? '导入到此目录' : '批量导入'}
              </DropdownMenuItem>
              <DropdownMenuItem data-tip="包含所有子目录、引用的子工作流和脚本" onSelect={() => download(path)}>
                <Download />
                {path ? '导出目录' : '导出全部'}
              </DropdownMenuItem>
              {path && path !== 'general' && (
                <>
                  <DropdownMenuItem
                    data-tip="修改名称或选择新的上级目录"
                    onSelect={() => edit({ action: 'rename', path })}
                  >
                    <Pencil />
                    重命名或移动
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    data-tip={count || list ? '请先移出工作流和子目录' : '删除当前空目录'}
                    disabled={!!count || !!list}
                    variant="destructive"
                    onSelect={() => edit({ action: 'remove', path })}
                  >
                    <Trash2 />
                    删除空目录
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {list && expanded && <ul>{list.map(tree)}</ul>}
      </li>
    )
  }
  return (
    <nav className="panel folder-panel" aria-label="分类目录">
      <div className="folder-heading">
        <button
          type="button"
          data-tip={visible ? '收起分类目录' : '展开分类目录'}
          aria-label="分类目录"
          aria-expanded={visible}
          onClick={() => show(!visible)}
        >
          {visible ? <ChevronDown /> : <ChevronRight />}
          <span>{visible ? '分类目录' : label(current) || '全部工作流'}</span>
        </button>
        <ActionButton
          label="新建目录"
          tooltip="在根目录中创建新目录"
          variant="ghost"
          size="icon-sm"
          onClick={() => edit({ action: 'create', path: '' })}
        >
          <FolderPlus />
        </ActionButton>
      </div>
      {visible && (
        <ul className="folder-list pretty-scroll">
          {tree({ path: '', count: (children.get('') ?? []).reduce((n, f) => n + f.count, 0) })}
        </ul>
      )}
    </nav>
  )
}
