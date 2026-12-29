export const periods = { minute: '按分钟', hour: '按小时', day: '每天', week: '每周', month: '每月', year: '每年' }
export type Period = keyof typeof periods
export const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
export const weekdays = [1, 2, 3, 4, 5, 6, 0]
const workWeek = weekdays.slice(0, 5)
export const pad = (n: number) => String(n).padStart(2, '0')
export const monthLength = (month: number) => [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]

export type Rule = {
  period: Period
  every: number
  hour: number
  minute: number
  day: number
  month: number
  days: number[]
}
export const standard: Rule = { period: 'week', every: 1, hour: 9, minute: 0, day: 1, month: 1, days: workWeek }

function span(value: string, limit: number) {
  if (value === '*') return 1
  if (!/^\*\/\d+$/.test(value)) return
  const count = Number(value.slice(2))
  if (count >= 1 && count < limit) return count
}
function inRange(value: string, low: number, high: number) {
  return /^\d{1,2}$/.test(value) && Number(value) >= low && Number(value) <= high
}
function parseDays(raw: string) {
  const selected = new Set<number>()
  for (const part of raw.split(',')) {
    const match = /^([0-7])(?:-([0-7]))?$/.exec(part)
    if (!match) return
    const first = Number(match[1]),
      last = Number(match[2] ?? match[1])
    if (last < first) return
    for (let i = first; i <= last; i++) selected.add(i % 7)
  }
  return weekdays.filter((d) => selected.has(d))
}

// Only translate expressions we can edit without changing the firing times.
// In particular, day-of-month and day-of-week together have OR semantics.
export function parseRule(cron: string): Rule | undefined {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return
  const [m, h, day, month, week] = parts
  const allDates = day === '*' && month === '*' && week === '*'
  const minuteStep = span(m, 60)
  if (minuteStep && h === '*' && allDates) return { ...standard, period: 'minute', every: minuteStep }
  if (!inRange(m, 0, 59)) return
  const minute = Number(m)
  const hourStep = span(h, 24)
  if (hourStep && allDates) return { ...standard, period: 'hour', every: hourStep, minute }
  if (!inRange(h, 0, 23)) return
  const base = { ...standard, hour: Number(h), minute }
  if (allDates) return { ...base, period: 'day' }
  if (day === '*' && month === '*') {
    const days = parseDays(week)
    if (days?.length) return { ...base, period: 'week', days }
  }
  if (week !== '*' || !inRange(day, 1, 31)) return
  if (month === '*') return { ...base, period: 'month', day: Number(day) }
  if (inRange(month, 1, 12) && Number(day) <= monthLength(Number(month)))
    return { ...base, period: 'year', month: Number(month), day: Number(day) }
}
export function encodeRule({ period, every, hour, minute, day, month, days }: Rule) {
  const step = every === 1 ? '*' : '*/' + every
  if (period === 'minute') return step + ' * * * *'
  if (period === 'hour') return minute + ' ' + step + ' * * *'
  const dates = period === 'month' || period === 'year' ? day : '*'
  const week = period !== 'week' ? '*' : days.join(',') === workWeek.join(',') ? '1-5' : days.join(',')
  return [minute, hour, dates, period === 'year' ? month : '*', week].join(' ')
}
export function describeRule(rule: Rule) {
  const { period, every, hour, minute, day, month, days } = rule
  if (period === 'minute')
    return every === 1 ? '每分钟' : (60 % every ? '每小时从整点起，每 ' : '每 ') + every + ' 分钟'
  if (period === 'hour')
    return (
      (every === 1 ? '每小时' : (24 % every ? '每天从零时起，每 ' : '每 ') + every + ' 小时') +
      '的第 ' +
      minute +
      ' 分钟'
    )
  const time = pad(hour) + ':' + pad(minute)
  if (period === 'week')
    return (
      (days.join(',') === workWeek.join(',') ? '周一至周五' : days.map((i) => weekdayNames[i]).join('、')) +
      ' ' +
      time
    )
  if (period === 'day') return '每天 ' + time
  return (period === 'year' ? '每年 ' + month + ' 月' : '每月') + day + ' 日 ' + time
}
