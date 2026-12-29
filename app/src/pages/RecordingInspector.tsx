import { ChoiceSelect } from '@/components/choice-select'
import { ArrowDown, ArrowUp, Copy, LockKeyhole, RotateCcw, Trash2, X } from 'lucide-react'
import { ActionButton } from '@/components/action-button'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  actions,
  locatorKinds,
  makeStep,
  needsSecret,
  operationTitle,
  type Locator,
  type Operation,
  type RecorderStep,
} from '@/lib/recording'

type Props = {
  step: RecorderStep
  number: number
  count: number
  busy: boolean
  canRecord: boolean
  close: () => void
  replace: () => void
  update: (step: RecorderStep) => void
  move: (offset: number) => void
  duplicate: () => void
  remove: () => void
}
const hints: Record<Locator['kind'], string> = {
  locator: '例如 #submit 或 [name="email"]',
  getByRole: '例如 button',
  getByText: '网页上显示的文字',
  getByLabel: '控件标签',
  getByPlaceholder: '输入框占位文字',
}

export function RecordingInspector({
  step,
  number,
  count,
  busy,
  canRecord,
  close,
  replace,
  update,
  move,
  duplicate,
  remove,
}: Props) {
  const patch = (changes: Partial<RecorderStep>) => update({ ...step, ...changes })
  const locator = step.locator
  return (
    <aside
      className="rec-inspector"
      aria-label="编辑操作"
      onKeyDown={(event) => {
        if (event.key === 'Escape') close()
      }}
    >
      <header>
        <h2>
          第 {number} 步 · {operationTitle(step)}
        </h2>
        <ActionButton
          label="关闭步骤编辑"
          tooltip="收起编辑面板 (Esc)"
          size="icon-sm"
          variant="ghost"
          onClick={close}
        >
          <X aria-hidden />
        </ActionButton>
      </header>
      <fieldset className="pretty-scroll" disabled={busy}>
        <div className="rec-step-tools">
          <ActionButton
            label={'上移步骤 ' + number}
            tooltip="提前执行这一步 (Alt + ↑)"
            size="icon-sm"
            variant="ghost"
            disabled={number === 1}
            onClick={() => move(-1)}
          >
            <ArrowUp aria-hidden />
          </ActionButton>
          <ActionButton
            label={'下移步骤 ' + number}
            tooltip="延后执行这一步 (Alt + ↓)"
            size="icon-sm"
            variant="ghost"
            disabled={number === count}
            onClick={() => move(1)}
          >
            <ArrowDown aria-hidden />
          </ActionButton>
          <ActionButton
            label={'复制步骤 ' + number}
            tooltip="在下一步创建副本"
            size="icon-sm"
            variant="ghost"
            onClick={duplicate}
          >
            <Copy aria-hidden />
          </ActionButton>
          <ActionButton
            label={'重录步骤 ' + number}
            tooltip="按当前连接方式重新录制，再选择一步替换"
            size="icon-sm"
            variant="ghost"
            disabled={!canRecord}
            onClick={replace}
          >
            <RotateCcw aria-hidden />
          </ActionButton>
          <ActionButton
            className="ml-auto"
            label={'删除步骤 ' + number}
            tooltip="删除这一步并连接前后节点"
            size="icon-sm"
            variant="ghost"
            onClick={remove}
          >
            <Trash2 aria-hidden />
          </ActionButton>
        </div>
        <label className="field">
          操作类型
          <ChoiceSelect
            aria-label="操作类型"
            data-tip="切换网页操作，保留可复用的定位方式"
            value={step.operation}
            onValueChange={(nextValue) => update(makeStep(nextValue as Operation, step))}
          >
            {!(step.operation in actions) && <option value={step.operation}>{step.operation}</option>}
            {Object.entries(actions).map(([key, title]) => (
              <option value={key} key={key}>
                {title}
              </option>
            ))}
          </ChoiceSelect>
        </label>
        {step.operation === 'navigate' && (
          <label className="field">
            页面地址
            <Input
              type="url"
              placeholder="https://example.com/"
              value={step.url ?? ''}
              onChange={(e) => patch({ url: e.target.value, network: undefined })}
            />
          </label>
        )}
        {step.network && (
          <details>
            <summary data-tip="展开主文档请求与响应状态">
              HTTP {step.network.status ?? '—'} · {step.network.method} · {step.network.resourceType ?? 'document'}
            </summary>
            <p className="mt-2 break-all">{step.network.url}</p>
          </details>
        )}
        {locator && (
          <>
            <label className="field">
              定位方式
              <ChoiceSelect
                aria-label={'步骤 ' + number + ' 定位方式'}
                data-tip="选择 Playwright 定位方法"
                value={locator.kind}
                onValueChange={(nextValue) =>
                  patch({ locator: { kind: nextValue as Locator['kind'], value: locator.value } })
                }
              >
                {locatorKinds.map((kind) => (
                  <option key={kind}>{kind}</option>
                ))}
              </ChoiceSelect>
            </label>
            <label className="field">
              定位值
              <Input
                placeholder={hints[locator.kind]}
                value={locator.value}
                onChange={(e) => patch({ locator: { ...locator, value: e.target.value } })}
              />
            </label>
            {locator.kind === 'getByRole' && (
              <label className="field">
                可访问名称
                <Input
                  value={String(locator.options?.name ?? '')}
                  onChange={(e) =>
                    patch({
                      locator: { ...locator, options: { ...locator.options, name: e.target.value || undefined } },
                    })
                  }
                />
              </label>
            )}
          </>
        )}
        {needsSecret(step) ? (
          <p className="rec-hidden-field">
            <LockKeyhole size={15} aria-hidden />
            已脱敏，回放时重新输入。工作流中请绑定凭据字段。
          </p>
        ) : (
          ['fill', 'type', 'select'].includes(step.operation) && (
            <>
              <label className="field">
                {Array.isArray(step.value) ? '多个选项，每行一个' : '输入值'}
                {Array.isArray(step.value) ? (
                  <textarea
                    value={step.value.join('\n')}
                    onChange={(e) => patch({ value: e.target.value.split('\n') })}
                  />
                ) : (
                  <Input value={String(step.value ?? '')} onChange={(e) => patch({ value: e.target.value })} />
                )}
              </label>
              {['fill', 'type'].includes(step.operation) && (
                <Button
                  data-tip="立即清除输入值，回放时再输入"
                  size="sm"
                  variant="outline"
                  onClick={() => patch({ sensitive: true })}
                >
                  <LockKeyhole aria-hidden />
                  标记为敏感输入
                </Button>
              )}
            </>
          )
        )}
        {step.operation === 'check' && (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={step.value !== false}
              onChange={(e) => patch({ value: e.target.checked })}
            />
            勾选
          </label>
        )}
        {['scroll', 'wait'].includes(step.operation) && !locator && (
          <label className="field">
            {step.operation === 'scroll' ? '垂直滚动距离（像素）' : '等待时间（毫秒）'}
            <Input
              type="number"
              min={step.operation === 'wait' ? 0 : undefined}
              max={step.operation === 'wait' ? 30000 : undefined}
              value={String(step.value ?? '')}
              onChange={(e) => patch({ value: e.target.value === '' ? '' : e.target.valueAsNumber })}
            />
          </label>
        )}
      </fieldset>
    </aside>
  )
}
