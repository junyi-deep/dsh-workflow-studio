import { useEffect, useState } from 'react'
import { CalendarClock, CodeXml } from 'lucide-react'
import { api, jsonBody } from '@/lib/api'
import {
  describeRule,
  encodeRule,
  monthLength,
  pad,
  parseRule,
  periods,
  standard,
  weekdayNames,
  weekdays,
  type Period,
  type Rule,
} from '@/lib/schedule-rule'
import { ChoiceSelect } from './choice-select'
import { Button } from './ui/button'
import { Input } from './ui/input'
import './schedule-editor.css'

const presets = [
  ['工作日 09:00', '0 9 * * 1-5'],
  ['每天 09:00', '0 9 * * *'],
  ['每小时', '0 * * * *'],
  ['每 15 分钟', '*/15 * * * *'],
]
const zones = Array.from(
  new Set([
    'Asia/Shanghai',
    'UTC',
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(Intl.supportedValuesOf?.('timeZone') ?? []),
  ]),
)
export function TimezonePicker({
  value,
  change,
  label = 'IANA 时区',
  inherit = false,
}: {
  value: string
  change: (v: string) => void
  label?: string
  inherit?: boolean
}) {
  return (
    <ChoiceSelect
      value={value}
      aria-label={label}
      data-tip="按城市或时区名称搜索"
      onValueChange={change}
      searchable
    >
      {inherit && <option value="">跟随工作流时区</option>}
      {value && !zones.includes(value) && <option value={value}>{value}</option>}
      {zones.map((zone) => (
        <option value={zone} key={zone}>
          {zone}
        </option>
      ))}
    </ChoiceSelect>
  )
}

type Preview = { overlap?: string[]; key: string; error?: string; dates?: string[] }
function NextRuns({
  cron,
  timezone,
  workflowId,
  exclude,
}: {
  cron: string
  timezone: string
  workflowId?: string
  exclude?: string
}) {
  const [preview, setPreview] = useState<Preview>()
  const key = JSON.stringify([cron, timezone, workflowId, exclude])
  const result = key === preview?.key ? preview : undefined
  const ready = cron.trim().split(/\s+/).length === 5 && /^[\d*,\s/-]+$/.test(cron)
  useEffect(() => {
    if (!ready) return
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(async () => {
      try {
        const { dates, overlap } = await api<{ dates: string[]; overlap?: string[] }>('/schedules/preview', {
          method: 'POST',
          signal,
          ...jsonBody({ cron, timezone, workflowId, exclude }),
        })
        if (!signal.aborted) setPreview({ key, dates, overlap })
      } catch (cause) {
        if (!signal.aborted) setPreview({ key, error: (cause as Error).message })
      }
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [cron, timezone, key, ready, workflowId, exclude])
  if (!ready) return <p className="schedule-hint">请填写五段 Cron，依次为分、时、日、月、周。</p>
  if (result?.error)
    return (
      <p role="status" className="schedule-hint">
        {result.error}
      </p>
    )
  const dates = result?.dates?.map((date) =>
    new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(date)),
  )
  return (
    <div className="schedule-upcoming" aria-label="执行时间预览" aria-live="polite">
      <span>接下来 3 次</span>
      {result?.overlap?.length ? (
        <p className="col-span-full text-[var(--yi-warning)]">
          与其他规则重合，可能执行多次。重合时间为
          {dates?.filter((_, i) => result.overlap?.includes(result.dates![i])).join('、')}
        </p>
      ) : null}
      {dates
        ? dates.map((date, i) => (
            <time key={i} dateTime={result?.dates?.[i]}>
              {date}
            </time>
          ))
        : '正在计算…'}
    </div>
  )
}

function NumberChoice({
  label,
  from = 0,
  to,
  value,
  change,
  unit = '',
}: {
  label: string
  from?: number
  to: number
  value: number
  change: (n: number) => void
  unit?: string
}) {
  return (
    <ChoiceSelect aria-label={label} value={value} onValueChange={(v) => change(Number(v))} searchable={false}>
      {Array.from({ length: to - from + 1 }, (_, i) => i + from).map((n) => (
        <option key={n} value={n}>
          {(unit ? n : pad(n)) + unit}
        </option>
      ))}
    </ChoiceSelect>
  )
}

function TimePicker({ rule, change }: { rule: Rule; change: (next: Rule) => void }) {
  const { period, every, month, day, hour, minute, days } = rule
  const set = (patch: Partial<Rule>) => change({ ...rule, ...patch })
  const interval = period === 'minute' || period === 'hour'
  const lastDay = period === 'year' ? monthLength(month) : 31
  function switchPeriod(next: Period) {
    const max = next === 'hour' ? 23 : 59
    set({
      period: next,
      every: every > max ? 1 : every,
      day: next === 'year' ? Math.min(day, monthLength(month)) : day,
    })
  }
  return (
    <>
      <div className="schedule-fields">
        <ChoiceSelect aria-label="循环周期" value={period} onValueChange={(v) => switchPeriod(v as Period)}>
          {Object.entries(periods).map(([key, title]) => (
            <option key={key} value={key}>
              {title}
            </option>
          ))}
        </ChoiceSelect>
        {interval && (
          <div className="schedule-time">
            每
            <NumberChoice
              label="执行间隔"
              from={1}
              to={period === 'hour' ? 23 : 59}
              value={every}
              unit={period === 'hour' ? ' 小时' : ' 分钟'}
              change={(every) => set({ every })}
            />
          </div>
        )}
        {period === 'year' && (
          <NumberChoice
            label="执行月份"
            from={1}
            to={12}
            value={month}
            unit=" 月"
            change={(month) => set({ month, day: Math.min(day, monthLength(month)) })}
          />
        )}
        {(period === 'year' || period === 'month') && (
          <NumberChoice
            label="执行日期"
            from={1}
            to={lastDay}
            value={day}
            unit=" 日"
            change={(day) => set({ day })}
          />
        )}
        {period !== 'minute' && (
          <div className="schedule-time">
            {period !== 'hour' && (
              <>
                <NumberChoice label="执行小时" to={23} value={hour} change={(hour) => set({ hour })} />
                <span>:</span>
              </>
            )}
            <NumberChoice
              label="执行分钟"
              to={59}
              value={minute}
              change={(minute) => set({ minute })}
              unit={period === 'hour' ? ' 分' : ''}
            />
          </div>
        )}
      </div>
      {period === 'week' && (
        <div className="schedule-days" role="group" aria-label="执行星期">
          {weekdays.map((d) => {
            const checked = days.includes(d)
            const last = checked && days.length === 1
            return (
              <button
                key={d}
                type="button"
                aria-pressed={checked}
                aria-disabled={last}
                data-tip={last ? '请至少保留一天' : (checked ? '取消' : '选择') + weekdayNames[d]}
                onClick={() => {
                  if (!last) set({ days: weekdays.filter((i) => (i === d ? !checked : days.includes(i))) })
                }}
              >
                {weekdayNames[d]}
              </button>
            )
          })}
        </div>
      )}
      {interval && (period === 'hour' ? 24 : 60) % every !== 0 && (
        <p className="schedule-hint">
          间隔会在{period === 'hour' ? '每天零点' : '每个整点'}重新计算，跨界时可能缩短。
        </p>
      )}
      {((period === 'year' && month === 2 && day === 29) || (period === 'month' && day > 28)) && (
        <p className="schedule-hint">没有该日期的月份会跳过。</p>
      )}
    </>
  )
}

export function ScheduleEditor({
  cron,
  timezone,
  change,
  setTimezone,
  workflowId,
  exclude,
}: {
  workflowId?: string
  exclude?: string
  cron: string
  timezone: string
  change: (cron: string) => void
  setTimezone?: (zone: string) => void
}) {
  const [visual, setVisual] = useState(() => !!parseRule(cron))
  const [remembered, remember] = useState<Rule>()
  const rule = remembered && encodeRule(remembered) === cron ? remembered : parseRule(cron)
  function edit(next: Rule) {
    remember(next)
    change(encodeRule(next))
  }
  return (
    <section aria-label="定时规则" className="schedule-editor">
      <div className="schedule-controls">
        <div className="schedule-mode" role="group" aria-label="时间设置方式">
          <button
            type="button"
            aria-pressed={visual}
            data-tip="选择重复周期、日期和时刻"
            onClick={() => setVisual(true)}
          >
            <CalendarClock aria-hidden />
            时间选择
          </button>
          <button
            type="button"
            aria-pressed={!visual}
            data-tip="手动填写五段 Cron 表达式"
            onClick={() => setVisual(false)}
          >
            <CodeXml aria-hidden />
            Cron 表达式
          </button>
        </div>
        {setTimezone && <TimezonePicker value={timezone} change={setTimezone} />}
      </div>
      {visual ? (
        rule ? (
          <TimePicker rule={rule} change={edit} />
        ) : (
          <div className="schedule-hint">
            当前表达式无法直接转换，已保留原值。可切回 Cron 编辑，或重新选择时间。
            <Button size="sm" variant="outline" onClick={() => edit(standard)}>
              改用工作日 09:00
            </Button>
          </div>
        )
      ) : (
        <>
          <label className="field">
            Cron（分 时 日 月 周）
            <Input
              aria-label="Cron（分 时 日 月 周）"
              className="font-mono"
              value={cron}
              onChange={(e) => change(e.target.value)}
              spellCheck={false}
            />
          </label>
          <div className="schedule-presets" aria-label="常用时间">
            {presets.map(([name, value]) => (
              <button
                type="button"
                key={name}
                data-tip={'使用 ' + value}
                aria-pressed={cron === value}
                onClick={() => change(value)}
              >
                {name}
              </button>
            ))}
          </div>
        </>
      )}
      <div className="schedule-summary">
        {rule && <strong>{describeRule(rule)}</strong>}
        {visual && <code>{cron}</code>}
        {!setTimezone && <span>{timezone}</span>}
      </div>
      <NextRuns cron={cron} timezone={timezone} workflowId={workflowId} exclude={exclude} />
    </section>
  )
}
