import type { BrowserCommand, BrowserLocator } from './adapters.js'
import { normalizeRecordingUrl, recordingInputPaths, recordingParts, recordingText } from '@dsh-workflow/shared'
import { redactSensitive } from './credentials.js'
import { recordedField, recordedText } from '@dsh-workflow/shared'
import { fillRecorded, extractRecorded } from './recorded-playwright.js'
import { WorkflowError } from './errors.js'

export interface BrowserRecorderStep {
  id: string
  operation: BrowserCommand['operation']
  timestamp: string
  url?: string
  locator?: BrowserLocator
  value?: unknown
  sensitive?: boolean
  afterAction?: boolean
  network?: { method: string; url: string; status?: number; resourceType?: string }
}

export interface BrowserRecording {
  version: '1.0'
  name: string
  startedAt: string
  finishedAt?: string
  initialUrl?: string
  steps: BrowserRecorderStep[]
}

function locatorExpression(locator: BrowserLocator): string {
  const value = JSON.stringify(locator.value)
  const clean = { ...locator.options }
  delete clean.recordedPlaceholder
  delete clean.byLabel
  const options = Object.keys(clean).length ? `, ${JSON.stringify(clean)}` : ''
  switch (locator.kind) {
    case 'locator':
      return `page.locator(${value}${options})`
    case 'getByRole':
      return `page.getByRole(${value}${options})`
    case 'getByText':
      return `page.getByText(${value}${options})`
    case 'getByLabel':
      return `page.getByLabel(${value}${options})`
    case 'getByPlaceholder':
      return `page.getByPlaceholder(${value}${options})`
  }
}

function requiresValue(step: BrowserRecorderStep) {
  return ['fill', 'type'].includes(step.operation) && (step.sensitive || step.value === '[REDACTED]')
}

function safeUrl(url: string): string {
  return normalizeRecordingUrl(url, sanitizeUrl)
}

function sanitizeUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error()
    parsed.username = ''
    parsed.password = ''
    for (const key of parsed.searchParams.keys()) {
      if (/pass(word)?|secret|token|api[-_]?key|authorization|cookie|credential|session/i.test(key))
        parsed.searchParams.set(key, '[REDACTED]')
    }
    return parsed.toString()
  } catch {
    throw new WorkflowError('Invalid recording URL', 'INVALID_RECORDING')
  }
}

// Generated files are standalone. Only path literals from the parser are
// serialized into source code. Values arrive as JSON when the script runs.
function parameterExpression(value: string, url = false): string {
  return recordingParts(value)
    .map((part) => {
      if (typeof part === 'string') return JSON.stringify(part)
      const expression = 'parameter(' + JSON.stringify(part.path) + ')'
      return url ? 'encodeURIComponent(' + expression + ')' : expression
    })
    .join(' + ')
}

function optionExpression(value: unknown): string {
  if (typeof value === 'string') return parameterExpression(value)
  if (Array.isArray(value)) return '[' + value.map(optionExpression).join(', ') + ']'
  return JSON.stringify(value)
}

export function resolveRecordingCommand(command: BrowserCommand, input: unknown): BrowserCommand {
  if (['open', 'navigate'].includes(command.operation) && command.url?.includes('{{')) {
    const template = safeUrl(command.url)
    return { ...command, url: recordingText(template, input, true) }
  }
  if (!['fill', 'type', 'select'].includes(command.operation) || command.options?.replaySensitive) return command
  const render = (v: unknown) => (typeof v === 'string' ? recordingText(v, input) : v)
  return { ...command, value: Array.isArray(command.value) ? command.value.map(render) : render(command.value) }
}

function recordedHint(step: BrowserRecorderStep) {
  const typed = step.locator?.options
  if (
    step.operation === 'fill' &&
    step.locator?.kind === 'getByLabel' &&
    typed?.exact === true &&
    typeof typed.recordedPlaceholder === 'string' &&
    typed.recordedPlaceholder.length <= 120 &&
    !requiresValue(step)
  )
    return typed.recordedPlaceholder
}

// A recorded route change is a consequence of the preceding interaction.
// If a user removes that interaction, keep the URL usable as a normal entry.
function followsAction(steps: BrowserRecorderStep[], index: number) {
  return (
    steps[index].operation === 'navigate' &&
    steps[index].afterAction === true &&
    index > 0 &&
    ['click', 'double-click', 'fill', 'check', 'select', 'type'].includes(steps[index - 1].operation)
  )
}

export function generatePlaywrightScript(recording: BrowserRecording): string {
  const lines = ["import { chromium } from 'playwright'", '']
  const parameters = recordingInputPaths([
    { operation: 'navigate', url: recording.initialUrl },
    ...recording.steps,
  ])
  if (parameters.length)
    lines.push(
      '// DSH_INPUT is a JSON object. Supply secrets separately with DSH_STEP_<number>.',
      "const input = JSON.parse(process.env.DSH_INPUT || '{}')",
      'function parameter(path) {',
      '  let value = input',
      "  for (const key of path.split('.')) {",
      "    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) throw new Error('Missing input.' + path)",
      '    value = value[key]',
      '  }',
      "  if (!['string', 'boolean', 'number'].includes(typeof value)) throw new Error('Invalid input.' + path)",
      '  return String(value)',
      '}',
      JSON.stringify(parameters) + '.forEach(parameter)',
      '',
    )
  if (recording.steps.some(requiresValue))
    lines.push(
      '// [REDACTED] Set each required environment variable before running this script.',
      'function secret(name) {',
      "  if (!process.env[name]) throw new Error('Missing value for ' + name)",
      '  return process.env[name]',
      '}',
      '',
    )
  if (recording.steps.some(recordedHint))
    lines.push(
      'const resolveField = ' + recordedField.toString(),
      'const fillRecorded = ' + fillRecorded.toString(),
      '',
    )
  if (recording.steps.some((step) => step.operation === 'extract-text'))
    lines.push(
      'const readText = ' + recordedText.toString(),
      'const extractRecorded = ' + extractRecorded.toString(),
      '',
    )
  lines.push('const browser = await chromium.launch({ headless: false })')
  // A later open creates another tab in the same session, preserving cookies.
  const multiplePages = recording.steps.some(
    (step, index) => step.operation === 'open' && (index > 0 || recording.initialUrl),
  )
  if (multiplePages) lines.push('const context = await browser.newContext()', 'let page = await context.newPage()')
  else lines.push('const page = await browser.newPage()')
  if (recording.initialUrl)
    lines.push(`await page.goto(${parameterExpression(safeUrl(recording.initialUrl), true)})`)
  for (const [index, step] of recording.steps.entries()) {
    if (index === 0 && step.operation === 'navigate' && recording.initialUrl && step.url === recording.initialUrl)
      continue
    const target = step.locator ? locatorExpression(step.locator) : 'page'
    const value = step.sensitive ? '[REDACTED]' : step.value
    const text = requiresValue(step)
      ? `secret('DSH_STEP_${index + 1}')`
      : ['fill', 'type'].includes(step.operation)
        ? parameterExpression(String(value ?? ''))
        : ''
    switch (step.operation) {
      case 'open': {
        if (index > 0 || recording.initialUrl) lines.push('page = await context.newPage()')
        if (step.url) {
          const url = safeUrl(step.url)
          if (!/^https?:\/\//.test(url) || step.url.length > 8192)
            throw new WorkflowError('Invalid recording URL', 'INVALID_RECORDING')
          lines.push(`await page.goto(${parameterExpression(url, true)})`)
        }
        break
      }
      case 'navigate': {
        const address = parameterExpression(safeUrl(step.url ?? String(value ?? '')), true)
        lines.push(
          followsAction(recording.steps, index)
            ? `await page.waitForURL(url => url.href === ${address}, { waitUntil: 'domcontentloaded' })`
            : `await page.goto(${address})`,
        )
        break
      }
      case 'click':
        lines.push(`await ${target}.click()`)
        break
      case 'double-click':
        lines.push(`await ${target}.dblclick()`)
        break
      case 'type':
        lines.push(`await ${target}.pressSequentially(${text})`)
        break
      case 'fill': {
        const hint = recordedHint(step)
        lines.push(
          hint
            ? `await fillRecorded(page, resolveField, ${JSON.stringify(step.locator!.value)}, ${JSON.stringify(hint)}, ${text})`
            : `await ${target}.fill(${text})`,
        )
        break
      }
      case 'select':
        lines.push(
          step.locator?.options?.byLabel === true && typeof value === 'string'
            ? `await ${target}.selectOption({ label: ${optionExpression(value)} })`
            : `await ${target}.selectOption(${optionExpression(value)})`,
        )
        break
      case 'check':
        lines.push(`await ${target}.${value === false ? 'uncheck' : 'check'}()`)
        break
      case 'wait':
        lines.push(
          step.locator
            ? `await ${target}.waitFor()`
            : `await page.waitForTimeout(${JSON.stringify(Number(value ?? 0))})`,
        )
        break
      case 'screenshot':
        lines.push(`await page.screenshot(${JSON.stringify(value ?? {})})`)
        break
      case 'extract-text':
        lines.push(
          `const extracted_${index + 1} = await extractRecorded(${step.locator ? target : "page.locator('body')"}, readText)`,
        )
        break
      case 'extract-elements':
        lines.push(`const elements_${index + 1} = await ${target}.all()`)
        break
      case 'evaluate':
        lines.push(`// Evaluate step omitted for safety; review and add it explicitly.`)
        break
      case 'scroll':
        lines.push(`await page.mouse.wheel(0, ${JSON.stringify(Number(value ?? 0))})`)
        break
      case 'upload-file':
        lines.push(`await ${target}.setInputFiles(${JSON.stringify(value)})`)
        break
      case 'download-file':
        lines.push(`const download_${index + 1} = await page.waitForEvent('download')`)
        break
      case 'close-page':
        lines.push('await page.close()')
        break
    }
  }
  lines.push('')
  return lines.join('\n')
}

export function recordingToBrowserCommands(recording: BrowserRecording): BrowserCommand[] {
  if (recording.version !== '1.0') throw new WorkflowError('Unsupported recorder version', 'INVALID_RECORDING')
  return recording.steps.map(
    (step, index) =>
      redactSensitive({
        operation: step.operation,
        ...(step.url ? { url: safeUrl(step.url) } : {}),
        ...(step.locator ? { locator: step.locator } : {}),
        ...(requiresValue(step)
          ? { value: '[REDACTED]' }
          : step.value !== undefined && !step.sensitive
            ? { value: step.value }
            : {}),
        options: {
          recorderStepId: step.id,
          ...(followsAction(recording.steps, index) ? { afterAction: true } : {}),
          ...(requiresValue(step) ? { replaySensitive: true } : {}),
        },
      }) as BrowserCommand,
  )
}
