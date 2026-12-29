import { useContext, useState } from 'react'
import { Copy, RefreshCw, CircleHelp, LockKeyhole, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { ActionButton } from '@/components/action-button'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import type { NodeDefinition } from '@/lib/types'
import { names } from './graph'
import { NodeIcon } from './GraphView'
import { capability, RefreshCatalog } from './node-capability'
import './enable-node.css'

function SandboxCommands({ image }: { image: string }) {
  const [windows, setWindows] = useState(() => /Windows/i.test(navigator.userAgent))
  const commands =
    'docker pull ' +
    image +
    '\n' +
    (windows ? '$env:DSH_WORKFLOW_SANDBOX = "docker"' : 'export DSH_WORKFLOW_SANDBOX=docker')
  return (
    <div className="node-shell">
      <div className="flex items-center justify-between gap-1">
        <div aria-label="终端类型" role="group" className="flex gap-1">
          <Button
            size="sm"
            variant={windows ? 'ghost' : 'secondary'}
            aria-pressed={!windows}
            onClick={() => setWindows(false)}
          >
            macOS / Linux
          </Button>
          <Button
            size="sm"
            variant={windows ? 'secondary' : 'ghost'}
            aria-pressed={windows}
            onClick={() => setWindows(true)}
          >
            PowerShell
          </Button>
        </div>
        <ActionButton
          size="icon-sm"
          variant="ghost"
          label="复制沙箱命令"
          tooltip="复制镜像下载和沙箱开关命令"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(commands)
              toast.success('已复制，请在启动服务的终端执行')
            } catch {
              toast.error('无法写入剪贴板，请选中命令复制。')
            }
          }}
        >
          <Copy />
        </ActionButton>
      </div>
      <pre>{commands}</pre>
      <p>环境变量仅对从本终端启动的进程生效。桌面启动器需在其启动环境中设置相同变量。</p>
    </div>
  )
}

type Props = {
  item: NodeDefinition
  add?: (item: NodeDefinition) => void
  catalog?: NodeDefinition[]
}

export function EnableNode({ item, add, catalog }: Props) {
  const [open, setOpen] = useState(false)
  const [checking, setChecking] = useState(false)
  const [status, setStatus] = useState('')
  const refresh = useContext(RefreshCatalog)
  const guide = capability(item)
  const name = names[item.type] || item.name
  const alternate = catalog?.find((n) => n.type === guide.alternative && n.available)
  const label = add ? '如何启用' + name : '查看' + name + '启用方法'
  async function check() {
    if (checking) return
    setChecking(true)
    setStatus('')
    try {
      const updated = await refresh()
      if (!updated) return setStatus('暂时无法连接服务，请检查工作台连接后再试。')
      const active = updated.find((n) => n.type === item.type)
      if (!active?.available) return setStatus('仍未启用。' + (active ? capability(active).reason : guide.reason))
      setOpen(false)
      if (add) add(active)
      toast.success(name + '已可用')
    } finally {
      setChecking(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!checking) {
          setStatus('')
          setOpen(next)
        }
      }}
    >
      <DialogTrigger asChild>
        <ActionButton
          className={add ? 'graph-library-item node-locked' : 'node-enable-link'}
          size="sm"
          variant={add ? 'ghost' : 'outline'}
          label={label}
          tooltip={guide.reason + ' 点击查看启用方法。'}
        >
          {add ? (
            <>
              <NodeIcon type={item.type} category={item.category} />
              <span className="min-w-0 truncate">
                {item.type.startsWith('code-') ? name.replace(/ 脚本$/, '') : name}
              </span>
              <span className="node-enable-mark">
                <CircleHelp />
                启用
              </span>
            </>
          ) : (
            <>
              <LockKeyhole />
              未启用 · 查看方法
            </>
          )}
        </ActionButton>
      </DialogTrigger>
      <DialogContent className="node-guide sm:max-w-lg" showCloseButton={!checking}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <NodeIcon type={item.type} category={item.category} />
            启用{name}
          </DialogTitle>
          <DialogDescription>{guide.reason}</DialogDescription>
        </DialogHeader>
        <ol>
          {guide.steps.map((step, index) => (
            <li key={step}>
              <span aria-hidden>{index + 1}</span>
              {step}
            </li>
          ))}
        </ol>
        {guide.image && <SandboxCommands image={guide.image} />}
        {status && (
          <p className="text-sm text-(--yi-warning)" role="status">
            {status}
          </p>
        )}
        <DialogFooter>
          {alternate && add && (
            <ActionButton
              variant="ghost"
              size="sm"
              label={'改用' + (names[alternate.type] || alternate.name)}
              tooltip="将可用的替代节点添加到画布"
              disabled={checking}
              onClick={() => {
                setOpen(false)
                add(alternate)
              }}
            >
              <Plus />
              改用{names[alternate.type] || alternate.name}
            </ActionButton>
          )}
          <ActionButton
            loading={checking}
            size="sm"
            label={add ? '重新检测并添加' : '重新检测'}
            tooltip={add ? '刷新宿主能力，启用成功后直接添加节点' : '刷新宿主能力，保留当前画布'}
            onClick={() => void check()}
          >
            <RefreshCw />
            {add ? '重新检测并添加' : '重新检测'}
          </ActionButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
