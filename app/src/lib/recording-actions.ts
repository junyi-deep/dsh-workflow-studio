import { recordedText } from '@dsh-workflow/shared'
import { guestAction } from '../../../dsh/guest-action.js'
import { SENSITIVE_FIELD } from '../../../dsh/recorder-script.js'
import { pageControls, readPage, type PageControl } from './recording-page.ts'
import type { Guest } from './dsh-browser'
import type { Locator, RecorderStep } from './recording'
import type { RecordingState } from './recording-browser'

export type Request = { operation: 'click' | 'fill' | 'select' | 'check'; target: string; value?: string }
type Outcome = { kind: 'recorded'; id: string } | { kind: 'cancelled' | 'miss'; message: string }
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// This function runs inside the guest. Pass the very same element that was
// checked to the action, even when the page supplies conflicting ARIA labels.
function interact(
  list: typeof pageControls,
  act: typeof guestAction,
  url: string,
  input: Request,
  approved: string,
) {
  const normalize = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()
  const matches = list(url, true).filter(
    (c) => c.action === input.operation && normalize(c.name) === normalize(input.target),
  )
  if (matches.length !== 1) return { missing: true, ambiguous: matches.length > 1 }
  const control = matches[0]
  const el = control.element!
  if (control.confirm || approved) {
    const form = (el as HTMLButtonElement).form
    const identity = JSON.stringify([
      control.locator,
      el.tagName,
      el.id,
      el.getAttribute('href'),
      el.getAttribute('formaction'),
      form?.action,
      form?.method,
    ])
    if (!approved) return { confirm: identity }
    if (approved !== identity) return { changed: true }
  }
  if (control.action === 'select' && control.options?.filter((o) => o === input.value).length !== 1)
    return { invalid: true }
  if (control.action === 'check' && (el as HTMLInputElement).type === 'radio' && input.value === 'false')
    return { radio: true }
  const value = input.operation === 'check' ? input.value === 'true' : input.value
  const result = act({ operation: input.operation, locator: control.locator, value }, el) as Record<
    string,
    unknown
  >
  if (result.pending || result.error) return { error: true }
  return { locator: control.locator }
}

// Only persist the exact semantic target the user/model addressed. Guest
// globals may be overridden. Never trust arbitrary selectors or extra keys.
function checkedLocator(raw: Locator, input: Request): Locator {
  const name = raw.kind === 'getByRole' ? raw.options?.name : raw.value
  const clean = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase()
  if (
    typeof name !== 'string' ||
    name.length > 180 ||
    clean(name) !== clean(input.target) ||
    SENSITIVE_FIELD.test(name)
  )
    throw new Error()
  if (input.operation === 'click' || input.operation === 'select') {
    const role = raw.value
    if (raw.kind !== 'getByRole' || typeof role !== 'string' || !/^[a-z][a-z-]{0,40}$/.test(role))
      throw new Error()
    return {
      kind: 'getByRole',
      value: role,
      options: { name, exact: true, ...(input.operation === 'select' ? { byLabel: true } : {}) },
    }
  }
  if (raw.kind !== 'getByLabel' && raw.kind !== 'getByPlaceholder') throw new Error()
  const hint = raw.options?.recordedPlaceholder
  const options: Record<string, unknown> = { exact: true }
  if (
    input.operation === 'fill' &&
    raw.kind === 'getByLabel' &&
    typeof hint === 'string' &&
    hint &&
    hint.length <= 120 &&
    !SENSITIVE_FIELD.test(hint)
  )
    options.recordedPlaceholder = hint
  return { kind: raw.kind, value: name, options }
}

export async function snapshot(guest: Guest, url: string, waitForResult: boolean) {
  const arg = JSON.stringify(url)
  const check = waitForResult
    ? '(' + recordedText.toString() + ")(document.querySelector('main') || document.body)===null ? null : "
    : ''
  const result = (await guest.executeJavaScript(
    check +
      '({page:(' +
      readPage.toString() +
      ')(' +
      arg +
      '),controls:(' +
      pageControls.toString() +
      ')(' +
      arg +
      ')})',
  )) as {
    page?: ReturnType<typeof readPage>
    controls: PageControl[]
  }
  const page = result?.page
  if (
    !page ||
    typeof page.text !== 'string' ||
    !['main', 'body'].includes(page.selector) ||
    !Array.isArray(result.controls)
  )
    return
  const controls = []
  let budget = 7400
  for (const { action, name, options } of result.controls.slice(0, 200)) {
    if (
      !['click', 'check', 'select', 'fill'].includes(action) ||
      typeof name !== 'string' ||
      name.length > 180 ||
      SENSITIVE_FIELD.test(name)
    )
      continue
    const item = {
      action,
      name,
      ...(action === 'select' && Array.isArray(options)
        ? { options: options.slice(0, 30).filter((o) => typeof o === 'string' && o.length <= 100) }
        : {}),
    }
    budget -= JSON.stringify(item).length + 1
    if (budget < 0) break
    controls.push(item)
  }
  return {
    selector: page.selector,
    text: JSON.stringify({ controls }) + '\n' + page.text.slice(0, 16000),
  }
}

function ask(status: HTMLElement, input: Request, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted || status.closest('aside')?.hidden) return resolve(false)
    const doc = status.ownerDocument
    const yes = doc.createElement('button'),
      no = doc.createElement('button')
    yes.textContent = '允许一次'
    no.textContent = '取消'
    yes.type = no.type = 'button'
    const finish = (answer: boolean) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      status.replaceChildren()
      resolve(answer)
    }
    const cancel = () => finish(false)
    const timer = setTimeout(cancel, 18000)
    signal.addEventListener('abort', cancel, { once: true })
    yes.onclick = () => finish(true)
    no.onclick = cancel
    const verb = input.operation === 'check' ? (input.value === 'true' ? '勾选' : '取消勾选') : '点击'
    status.replaceChildren('允许' + verb + '「' + input.target + '」？', yes, no)
  })
}

export async function perform(
  input: Request,
  {
    guest,
    url,
    steps,
    state,
    status,
    signal,
    active,
    landing,
  }: {
    guest: Guest
    url: string
    steps: RecorderStep[]
    state: RecordingState
    status: HTMLElement
    signal: AbortSignal
    active: () => boolean
    landing?: string
  },
): Promise<Outcome> {
  const epoch = state.page()
  const valid = () =>
    active() && state.ready() && guest.closest('dialog')?.open && guest.getURL() === url && state.page() === epoch
  let approved = ''
  const deadline = Date.now() + 2400
  const miss = (message: string): Outcome => ({ kind: 'miss', message })
  for (;;) {
    if (!valid()) return miss('页面已变化，未执行。请重新观察。')
    const index = steps.length
    if (index >= 4999) throw new Error()
    const source =
      '(' +
      interact.toString() +
      ')(' +
      pageControls.toString() +
      ',' +
      guestAction.toString() +
      ',' +
      JSON.stringify(url) +
      ',' +
      JSON.stringify(input) +
      ',' +
      JSON.stringify(approved) +
      ')'
    const result = (await guest.executeJavaScript(source)) as ReturnType<typeof interact>
    if (result.confirm) {
      if (approved || typeof result.confirm !== 'string' || result.confirm.length > 4096) throw new Error()
      if (!(await ask(status, input, signal)))
        return { kind: 'cancelled', message: '本次操作已取消，未执行。请勿重复请求。' }
      if (steps.length !== index) return miss('录制步骤已变化，未执行。请重新观察。')
      approved = result.confirm
      continue
    }
    if (result.changed) return miss('确认后目标已变化，未执行。请重新观察。')
    if (result.missing) {
      if (result.ambiguous) return miss('多个控件同名，未执行。请手动操作。')
      if (Date.now() > deadline) return miss('控件已变化，未执行。请按最新可见控件重新规划，不要重复失效目标。')
      await delay(160)
      continue
    }
    if (result.invalid) return miss('选项不存在或重名，请从最新选项中选择。')
    if (result.radio) return miss('单选项不能直接取消，请选择其他选项。')
    if (!result.locator || !active()) throw new Error()
    const step: RecorderStep = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      url,
      operation: input.operation,
      locator: checkedLocator(result.locator, input),
      value: input.operation === 'check' ? input.value === 'true' : input.value,
    }
    // A click can synchronously navigate. Keep the action before that
    // navigation and preserve any SPA state during replay.
    const native = steps[index]
    if (!(
      step.operation === 'check' &&
      native?.operation === 'check' &&
      native.value === step.value &&
      JSON.stringify(native.locator) === JSON.stringify(step.locator)
    ))
      steps.splice(index, 0, step)
    const next = steps[index + 1]
    if (next?.operation === 'navigate') next.afterAction = true
    const id = steps[index].id
    if (landing && steps[index - 1]?.id === landing) steps.splice(index - 1, 1)
    state.update()
    await delay(350)
    return { kind: 'recorded', id }
  }
}
