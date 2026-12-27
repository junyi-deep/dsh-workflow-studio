import { useState } from 'react'
import { Play } from 'lucide-react'
import { ActionButton } from '@/components/action-button'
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
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { useApiData } from '@/hooks/use-api'
import { api, jsonBody } from '@/lib/api'
import type { Definition, Inspection } from './graph'
import { problem } from './editor'
import { Choice } from './NodeSettings'
import { AdvancedEditor } from './AdvancedEditor'

export type RunInput = {
  input: unknown
  triggerNodeId?: string
  priority: number
  timeoutMs: number
  confirmRisk: boolean
}

export function RunDialog({
  definition,
  version,
  dirty,
  close,
  run,
  locate,
}: {
  definition: Definition
  version: number
  dirty: boolean
  close: () => void
  run: (input: RunInput) => Promise<void>
  locate: (id: string) => void
}) {
  const validation = useApiData<Inspection>(() =>
    api('/workflows/validate', { method: 'POST', ...jsonBody({ definition }) }),
  )
  const triggers = definition.nodes.filter((node) => node.type.endsWith('-trigger'))
  const [entry, setEntry] = useState(
    triggers.find((node) => node.type === 'manual-trigger')?.id ?? triggers[0]?.id,
  )
  const [input, setInput] = useState(
    JSON.stringify(definition.exampleInput === undefined ? {} : definition.exampleInput, null, 2),
  )
  const [priority, setPriority] = useState(0)
  const [timeout, setTimeoutValue] = useState(definition.settings.maxExecutionMs)
  const [confirmed, confirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const result = validation.data
  const blocked =
    !result?.valid ||
    result.warnings.some((issue) => ['NODE_UNAVAILABLE', 'MISSING_SECURE_INPUT'].includes(issue.code ?? ''))
  const risks = result?.risks ?? []
  async function submit() {
    if (busy || blocked || (risks.length && !confirmed)) return
    if (!Number.isInteger(priority) || Math.abs(priority) > 100) {
      setError('优先级必须是 -100 至 100 的整数')
      return
    }
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 86400000) {
      setError('超时必须是 1 至 86400000 的整数')
      return
    }
    setBusy(true)
    setError('')
    try {
      await run({
        input: JSON.parse(input),
        triggerNodeId: entry,
        priority,
        timeoutMs: timeout,
        confirmRisk: confirmed,
      })
    } catch (cause) {
      setError(cause instanceof SyntaxError ? '输入必须是有效的 JSON' : problem(cause))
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
      <DialogContent className="pretty-scroll max-h-[90dvh] overflow-auto">
        <DialogHeader>
          <DialogTitle>运行工作流</DialogTitle>
          <DialogDescription>
            {definition.name} · {dirty ? '保存为 v' + (version + 1) + ' 后运行' : '运行 v' + version}
          </DialogDescription>
        </DialogHeader>
        {triggers.length > 1 && (
          <Choice
            title="触发入口"
            value={entry}
            set={setEntry}
            options={triggers.map((node) => [node.id, node.name])}
          />
        )}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="debug-input">输入 JSON</Label>
            {definition.exampleInput !== undefined && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setInput(JSON.stringify(definition.exampleInput, null, 2))}
              >
                恢复示例输入
              </Button>
            )}
          </div>
          <Textarea
            id="debug-input"
            spellCheck={false}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            className="graph-json min-h-32"
          />
          <AdvancedEditor title="运行输入 JSON" value={input} apply={setInput} />
          <p className="text-xs text-muted-foreground">
            支持对象、数组、数值或带双引号的文本。请使用凭据引用传递密钥。
          </p>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-2">
            <Label htmlFor="debug-priority">优先级</Label>
            <Input
              id="debug-priority"
              type="number"
              min={-100}
              max={100}
              value={priority}
              onChange={(event) => setPriority(Number(event.target.value))}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="debug-timeout">超时（ms）</Label>
            <Input
              id="debug-timeout"
              type="number"
              min={1}
              max={86400000}
              value={timeout}
              onChange={(event) => setTimeoutValue(Number(event.target.value))}
            />
          </div>
        </div>
        {validation.loading && <p className="text-xs text-muted-foreground">检查节点配置与执行路径…</p>}
        {validation.error && (
          <p className="graph-error" role="alert">
            {validation.error.message}
          </p>
        )}
        {result?.errors.map((issue, i) => (
          <div className="graph-error" key={i}>
            {issue.message}
            {issue.nodeId && (
              <Button
                size="sm"
                variant="link"
                onClick={() => {
                  close()
                  locate(issue.nodeId!)
                }}
              >
                定位节点
              </Button>
            )}
          </div>
        ))}
        {result?.warnings.map((issue, i) => (
          <p className="text-xs text-[var(--yi-warning)]" key={i}>
            {issue.message}
          </p>
        ))}
        {result?.valid && result.plan?.length > 0 && (
          <div className="text-xs leading-5 text-muted-foreground">
            <p className="mb-1 font-medium text-foreground">执行计划 · {result.plan.length} 个节点</p>
            <div className="mt-1 max-h-24 overflow-auto">
              {result.plan.map((line, index) => (
                <p key={index}>{line}</p>
              ))}
            </div>
          </div>
        )}
        {risks.length > 0 && (
          <div className="space-y-3 rounded-lg bg-[var(--yi-warning-soft)] p-3 text-xs text-[var(--yi-warning)]">
            <p>{risks.join('、')}</p>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />
              我已核对以上操作，允许本次执行
            </label>
          </div>
        )}
        {error && (
          <p role="alert" className="graph-error">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={busy}>
            取消
          </Button>
          <ActionButton
            label="开始运行"
            tooltip="使用以上输入启动一次执行"
            loading={busy}
            disabled={blocked || Boolean(risks.length && !confirmed)}
            onClick={() => void submit()}
          >
            <Play aria-hidden />
            开始运行
          </ActionButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
