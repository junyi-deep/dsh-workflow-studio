import { HelpTip } from '@/components/context-help'
import { ChoiceSelect } from '@/components/choice-select'
import { useState, type CSSProperties } from 'react'
import { Link } from 'react-router'
import { Copy, KeyRound, Link2, Plus, ShieldCheck, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { ActionButton } from '@/components/action-button'
import { EmptyState, ErrorState, PageLoading } from '@/components/page-state'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useApiData } from '@/hooks/use-api'
import { api, ApiError, post } from '@/lib/api'
import { formatFullDate } from '@/lib/format'
import type { Capabilities, Credential } from '@/lib/types'

type CredentialType = Credential['type']
const kinds: Record<CredentialType, { name: string; fields: string[]; hint: string }> = {
  'api-key': { name: 'API Key', fields: ['apiKey'], hint: 'HTTP 请求默认使用 X-API-Key 请求头，可在节点中修改。' },
  'bearer-token': {
    name: 'Bearer Token',
    fields: ['token'],
    hint: '只填令牌内容，HTTP 节点会自动加上 Bearer 前缀。',
  },
  'basic-auth': {
    name: 'Basic Auth',
    fields: ['username', 'password'],
    hint: 'HTTP 节点会使用用户名和密码生成 Basic 认证头。',
  },
  oauth2: {
    name: 'OAuth 2.0',
    fields: ['accessToken', 'clientId', 'clientSecret'],
    hint: 'HTTP 节点仅使用访问令牌，不会自动刷新。客户端信息可选。',
  },
  cookie: { name: 'Cookie', fields: ['cookie'], hint: '仅填 Cookie 请求头的值，发送前请确认目标域名。' },
  database: {
    name: '数据库连接',
    fields: ['connectionString'],
    hint: '用于保存连接字符串，HTTP 节点不支持此类型。',
  },
  custom: { name: '自定义', fields: ['value'], hint: 'HTTP 节点将完整值写入指定请求头，默认使用 Authorization。' },
}
const optional = new Set(['clientId', 'clientSecret'])
const options = Object.entries(kinds).map(([value, kind]) => (
  <option key={value} value={value}>
    {kind.name}
  </option>
))

export default function Credentials() {
  const credentials = useApiData(() => api<Credential[]>('/credentials'))
  const capabilities = useApiData(() => api<Capabilities>('/capabilities'))
  const [adding, setAdding] = useState(false)
  const [selected, setSelected] = useState<Credential>()
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('')
  const rows =
    credentials.data?.filter(
      (row) =>
        (!filter || filter === row.type) &&
        (row.name + ' ' + row.id).toLowerCase().includes(search.trim().toLowerCase()),
    ) ?? []
  const unavailable = capabilities.data?.credentials === false

  async function copyId(id: string) {
    try {
      await navigator.clipboard.writeText(id)
      toast.success('已复制凭据 ID')
    } catch {
      toast.error('无法访问剪贴板，请在引用详情中手动复制 ID')
    }
  }

  return (
    <div className="studio-page">
      <header className="page-heading">
        <div className="flex items-center gap-1.5">
          <h1>凭据</h1>
          <HelpTip label="凭据说明" text="在节点中按名称选择凭据。列表只显示字段名称，保存后无法查看原值。" />
        </div>
        <Button
          disabled={unavailable}
          data-tip={unavailable ? '服务未启用凭据加密，请先配置主密钥' : '添加新的加密凭据'}
          onClick={() => setAdding(true)}
        >
          <Plus aria-hidden />
          添加凭据
        </Button>
      </header>
      {unavailable && (
        <p role="status" className="notice">
          服务尚未配置加密主密钥，暂时无法添加凭据。请在服务端设置 DSH_WORKFLOW_MASTER_KEY 后重启。
        </p>
      )}
      <section
        className="panel overflow-hidden"
        style={
          { '--columns': '1.4fr 1fr 1fr 118px', '--middle': '1fr 1fr 118px', '--small': '1fr' } as CSSProperties
        }
      >
        <div className="toolbar filters">
          <Input
            type="search"
            aria-label="搜索凭据"
            placeholder="搜索凭据名称或 ID"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <ChoiceSelect aria-label="筛选凭据类型" value={filter} onValueChange={setFilter}>
            <option value="">全部类型</option>
            {options}
          </ChoiceSelect>
          <span className="muted">共 {rows.length} 项</span>
        </div>
        {credentials.loading ? (
          <div className="p-4">
            <PageLoading />
          </div>
        ) : credentials.error ? (
          <ErrorState message={credentials.error.message} retry={() => void credentials.refresh()} />
        ) : !credentials.data?.length ? (
          <EmptyState title="还没有凭据" description="添加凭据后即可在节点中引用，避免把密钥直接写入工作流。" />
        ) : !rows.length ? (
          <EmptyState
            title="没有匹配的凭据"
            description="尝试其他名称或类型。"
            action={
              <Button
                variant="outline"
                onClick={() => {
                  setSearch('')
                  setFilter('')
                }}
              >
                清除筛选
              </Button>
            }
          />
        ) : (
          <>
            <div className="studio-table header" aria-hidden>
              <span>名称与类型</span>
              <span className="hide-mid">字段名称</span>
              <span>更新时间</span>
              <span className="text-right">操作</span>
            </div>
            {rows.map((row) => (
              <article className="studio-table text-sm" key={row.id}>
                <button
                  className="studio-name"
                  data-tip="查看凭据 ID 和工作流引用"
                  onClick={() => setSelected(row)}
                >
                  <span className="control-icon">
                    <KeyRound className="size-4" aria-hidden />
                  </span>
                  <span className="min-w-0">
                    <strong>{row.name}</strong>
                    <small>
                      {kinds[row.type].name} · {row.id.slice(0, 8)}
                    </small>
                  </span>
                </button>
                <span className="muted hide-mid">{row.fields.join('、')}</span>
                <time className="muted" dateTime={row.updatedAt}>
                  {formatFullDate(row.updatedAt)}
                </time>
                <div className="row-actions">
                  <ActionButton
                    label={'复制 ' + row.name + ' 的 ID'}
                    tooltip="复制凭据 ID"
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => void copyId(row.id)}
                  >
                    <Copy aria-hidden />
                  </ActionButton>
                  <ActionButton
                    label={'查看 ' + row.name + ' 的引用'}
                    tooltip="查看哪些工作流正在使用此凭据"
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => setSelected(row)}
                  >
                    <Link2 aria-hidden />
                  </ActionButton>
                  <ActionButton
                    label={'删除 ' + row.name}
                    tooltip="检查引用并删除凭据"
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => setSelected(row)}
                  >
                    <Trash2 aria-hidden />
                  </ActionButton>
                </div>
              </article>
            ))}
          </>
        )}
      </section>
      {adding && (
        <CredentialForm
          onClose={() => setAdding(false)}
          onSaved={() => {
            setAdding(false)
            setSearch('')
            setFilter('')
            void credentials.refresh(true)
          }}
        />
      )}
      {selected && (
        <References
          credential={selected}
          onClose={() => setSelected(undefined)}
          onDeleted={() => {
            setSelected(undefined)
            void credentials.refresh(true)
          }}
        />
      )}
    </div>
  )
}

function CredentialForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState('')
  const [type, setType] = useState<CredentialType>('api-key')
  const [values, setValues] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const kind = kinds[type]
  async function create() {
    if (busy) return
    if (!name.trim() || kind.fields.some((field) => !optional.has(field) && !values[field]?.trim())) {
      toast.error('请填写凭据名称和所有必填字段')
      return
    }
    const fields = Object.fromEntries(
      kind.fields.filter((field) => values[field]?.trim()).map((field) => [field, values[field]]),
    )
    setBusy(true)
    try {
      await post('/credentials', { name: name.trim(), type, fields })
      toast.success('凭据已安全保存')
      onSaved()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>添加凭据</DialogTitle>
          <DialogDescription>凭据加密保存。关闭弹窗会清空尚未提交的内容。</DialogDescription>
        </DialogHeader>
        <form
          className="studio-block"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault()
            void create()
          }}
        >
          <label className="field">
            <span>名称</span>
            <Input
              required
              maxLength={160}
              value={name}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如 生产环境 API"
              autoComplete="off"
            />
          </label>
          <div className="field">
            <div className="flex items-center gap-1">
              <label htmlFor="credential-kind">凭据类型</label>
              <HelpTip text={kind.hint} label="凭据类型说明" />
            </div>
            <ChoiceSelect
              id="credential-kind"
              aria-label="凭据类型"
              value={type}
              disabled={busy}
              onValueChange={(nextValue) => {
                setType(nextValue as CredentialType)
                setValues({})
              }}
            >
              {options}
            </ChoiceSelect>
          </div>
          {kind.fields.map((field) => (
            <label key={field} className="field">
              <span>
                {field}
                {optional.has(field) && '（可选）'}
              </span>
              <Input
                type="password"
                aria-label={field}
                disabled={busy}
                required={!optional.has(field)}
                autoComplete="new-password"
                spellCheck={false}
                value={values[field] ?? ''}
                onChange={(event) => setValues({ ...values, [field]: event.target.value })}
              />
            </label>
          ))}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" disabled={busy} data-tip="将凭据提交给服务端加密保存">
              <ShieldCheck aria-hidden />
              {busy ? '正在保存…' : '安全保存'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function References({
  credential,
  onClose,
  onDeleted,
}: {
  credential: Credential
  onClose: () => void
  onDeleted: () => void
}) {
  const path = '/credentials/' + encodeURIComponent(credential.id)
  const references = useApiData(() => api<{ id: string; name: string }[]>(path + '/references'))
  const [busy, setBusy] = useState(false)
  const canDelete = !references.error && !references.loading && references.data?.length === 0
  async function remove() {
    if (busy || !canDelete) return
    setBusy(true)
    try {
      await api(path, { method: 'DELETE' })
      toast.success('已删除凭据')
      onDeleted()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '删除失败')
      if (cause instanceof ApiError && cause.status === 409) await references.refresh()
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="break-all">{credential.name}</DialogTitle>
          <DialogDescription className="break-all">
            {kinds[credential.type].name} · {credential.id}
          </DialogDescription>
        </DialogHeader>
        <p className="muted">字段名称 · {credential.fields.join('、')}</p>
        {references.loading ? (
          <PageLoading rows={1} />
        ) : references.error ? (
          <ErrorState message={references.error.message} retry={() => void references.refresh()} />
        ) : references.data?.length ? (
          <>
            <p className="notice">
              仍有 {references.data.length} 个工作流引用此凭据，暂时无法删除。请先移除引用并等待相关执行结束。
            </p>
            <div className="studio-block max-h-64 overflow-auto">
              {references.data.map((row) => (
                <Link
                  key={row.id}
                  to={'/designer/' + row.id}
                  className="text-link"
                  data-tip="在设计器中查看此工作流"
                >
                  <Link2 className="size-4 shrink-0" aria-hidden />
                  {row.name}
                </Link>
              ))}
            </div>
          </>
        ) : (
          <p className="notice">
            当前工作流和进行中的执行均未引用此凭据。删除后无法找回，依赖此凭据的旧版本将无法直接运行。
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            关闭
          </Button>
          <Button
            variant="destructive"
            disabled={!canDelete || busy}
            data-tip={canDelete ? '永久删除此凭据，操作不可撤销' : '仅可删除未被引用的凭据'}
            onClick={() => void remove()}
          >
            <Trash2 aria-hidden />
            {busy ? '正在删除…' : '确认删除凭据'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
