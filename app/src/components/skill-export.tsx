import { useEffect, useId, useRef, useState } from 'react'
import { Download, FileText, FolderCode, FolderOpen, PackageOpen, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { API_BASE, authFetch, jsonBody } from '@/lib/api'
import type { WorkflowDefinition, WorkflowRecord } from '@/lib/types'
import type { Recording } from '@/lib/recording'
import { ActionButton } from './action-button'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
import './skill-export.css'

type Source = { workflow: WorkflowRecord } | { definition: WorkflowDefinition } | { recording: Recording }

async function downloadSkill(source: Source, signal: AbortSignal) {
  // The authenticated Studio endpoint masks both drafts and stored records before
  // packing. A generic client mask can corrupt step IDs used as binding keys.
  const payload =
    'workflow' in source ? { workflowId: source.workflow.id, expectedVersion: source.workflow.version } : source
  const response = await authFetch(API_BASE + '/skills/export', {
    method: 'POST',
    ...jsonBody(payload),
    signal,
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(
      body?.error?.message ?? body?.message ?? '导出失败（HTTP ' + response.status + '），请稍后重试。',
    )
  }
  if (!/^application\/zip\b/i.test(response.headers.get('content-type') ?? ''))
    throw new Error('工作流服务未返回 ZIP 文件，请检查插件版本。')
  const blob = await response.blob()
  if (signal.aborted) return
  const header = response.headers.get('content-disposition') ?? ''
  const filename = /filename="?([\w-]+\.zip)"?/i.exec(header)?.[1] ?? 'dsh-skill.zip'
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = filename
  try {
    document.body.appendChild(link)
    link.click()
  } finally {
    link.remove()
    // Allow the desktop WebView to begin reading before releasing the blob.
    window.setTimeout(() => URL.revokeObjectURL(link.href), 5000)
  }
}

export function SkillExportDialog({
  source,
  close,
  triggerId,
}: {
  source: Source
  close: () => void
  triggerId: string
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  const recording = 'recording' in source
  const item = 'workflow' in source ? source.workflow.definition : recording ? source.recording : source.definition
  const version = 'workflow' in source ? 'v' + source.workflow.version : recording ? '当前录制' : '当前画布'
  const contents = [
    { icon: FileText, path: 'SKILL.md', info: '用途、使用条件和操作说明' },
    {
      icon: FolderCode,
      path: 'scripts/',
      info: recording ? 'Playwright 脚本和导入工具' : '导入工具及流程引用的脚本和源码',
    },
    {
      icon: FolderOpen,
      path: 'references/',
      info: recording ? '录制步骤、清单和使用指南' : '工作流定义、清单和使用指南',
    },
  ]
  async function start() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    try {
      await downloadSkill(source, controller.signal)
      if (controller.signal.aborted) return
      toast.success('Skill 已打包，正在下载 ZIP 文件')
      close()
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          cause instanceof Error && !(cause instanceof TypeError)
            ? cause.message
            : '无法连接工作流服务，请稍后重试。',
        )
    } finally {
      request.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  function cancel() {
    request.current?.abort()
    close()
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel()
      }}
    >
      <DialogContent
        className="grid-cols-1"
        onCloseAutoFocus={(event) => {
          const trigger = document.getElementById(triggerId)
          if (trigger) {
            event.preventDefault()
            trigger.focus()
          }
        }}
      >
        <DialogHeader className="text-left">
          <DialogTitle>导出 Skill</DialogTitle>
          <DialogDescription>
            {item.name} · {version} ·{' '}
            {'steps' in item ? item.steps.length + ' 个步骤' : item.nodes.length + ' 个节点'}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          <p>接收方解压 ZIP 后，可按 SKILL.md 中的说明使用。</p>
          <ul className="divide-y rounded-lg border px-3">
            {contents.map(({ icon: Icon, path, info }) => (
              <li key={path} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2.5">
                <Icon aria-hidden className="size-4 text-muted-foreground" />
                <code className="w-25 text-xs font-medium">{path}</code>
                <span className="text-xs leading-5 text-muted-foreground">{info}</span>
              </li>
            ))}
          </ul>
          {recording && !source.recording.initialUrl && (
            <p className="notice">此脚本接续已有网页，独立运行前请先指定起始页面。</p>
          )}
          <p className="flex gap-2 text-xs leading-5 text-muted-foreground">
            <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
            已识别的敏感字段会脱敏，压缩包不含凭据库或执行记录。分享前请检查网址、输入值和源码中的业务数据。
          </p>
          {error && (
            <p role="alert" className="notice problem">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={cancel}>
            {busy ? '停止导出' : '取消'}
          </Button>
          <Button
            aria-label="下载 Skill ZIP"
            data-tip={busy ? '正在生成压缩包，可随时停止导出' : '将 Skill 压缩包下载到本机'}
            aria-disabled={busy}
            aria-busy={busy}
            className="aria-disabled:opacity-50"
            onClick={() => void start()}
          >
            <Download aria-hidden />
            {busy ? '正在打包…' : '下载 Skill ZIP'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function SkillExportButton({ source, blocked }: { source: Source; blocked?: string }) {
  const triggerId = useId()
  const [snapshot, setSnapshot] = useState<Source>()
  return (
    <>
      <ActionButton
        id={triggerId}
        label="导出 Skill"
        tooltip={blocked || '导出 Skill，分享脚本、参考文件和使用说明'}
        variant="ghost"
        size="sm"
        aria-haspopup="dialog"
        aria-disabled={!!blocked}
        className="aria-disabled:opacity-50"
        onClick={() => (blocked ? toast.info(blocked) : setSnapshot(source))}
      >
        <PackageOpen aria-hidden />
        <span className="graph-word">导出 Skill</span>
      </ActionButton>
      {snapshot && (
        <SkillExportDialog source={snapshot} triggerId={triggerId} close={() => setSnapshot(undefined)} />
      )}
    </>
  )
}
