import type { BrowserCommand, BrowserLocator } from './adapters.js'
import { redactSensitive } from './credentials.js'
import { WorkflowError } from './errors.js'

export interface BrowserRecorderStep {
  id: string
  operation: BrowserCommand['operation']
  timestamp: string
  url?: string
  locator?: BrowserLocator
  value?: unknown
  sensitive?: boolean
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
  const options = locator.options ? `, ${JSON.stringify(locator.options)}` : ''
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
  try {
    const parsed = new URL(url)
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

export function generatePlaywrightScript(recording: BrowserRecording): string {
  const lines = ["import { chromium } from 'playwright'", '']
  if (recording.steps.some(requiresValue))
    lines.push(
      '// [REDACTED] Set each required environment variable before running this script.',
      'function secret(name) {',
      "  if (!process.env[name]) throw new Error('Missing value for ' + name)",
      '  return process.env[name]',
      '}',
      '',
    )
  lines.push('const browser = await chromium.launch({ headless: false })', 'try {')
  const start = lines.length
  lines.push('const page = await browser.newPage()')
  if (recording.initialUrl) lines.push(`await page.goto(${JSON.stringify(safeUrl(recording.initialUrl))})`)
  for (const [index, step] of recording.steps.entries()) {
    if (index === 0 && step.operation === 'navigate' && recording.initialUrl && step.url === recording.initialUrl)
      continue
    const target = step.locator ? locatorExpression(step.locator) : 'page'
    const value = step.sensitive ? '[REDACTED]' : step.value
    const text = requiresValue(step) ? `secret('DSH_STEP_${index + 1}')` : JSON.stringify(String(value ?? ''))
    switch (step.operation) {
      case 'open':
        lines.push('// Open uses the browser supplied by the caller.')
        break
      case 'navigate':
        lines.push(`await page.goto(${JSON.stringify(safeUrl(step.url ?? String(value ?? '')))})`)
        break
      case 'click':
        lines.push(`await ${target}.click()`)
        break
      case 'double-click':
        lines.push(`await ${target}.dblclick()`)
        break
      case 'type':
        lines.push(`await ${target}.pressSequentially(${text})`)
        break
      case 'fill':
        lines.push(`await ${target}.fill(${text})`)
        break
      case 'select':
        lines.push(`await ${target}.selectOption(${JSON.stringify(value)})`)
        break
      case 'check':
        lines.push(`await ${target}.${value === false ? 'uncheck' : 'check'}()`)
        break
      case 'wait':
        lines.push(`await page.waitForTimeout(${JSON.stringify(Number(value ?? 0))})`)
        break
      case 'screenshot':
        lines.push(`await page.screenshot(${JSON.stringify(value ?? {})})`)
        break
      case 'extract-text':
        lines.push(`const extracted_${step.id.replace(/[^a-zA-Z0-9]/g, '_')} = await ${target}.innerText()`)
        break
      case 'extract-elements':
        lines.push(`const elements_${step.id.replace(/[^a-zA-Z0-9]/g, '_')} = await ${target}.all()`)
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
        lines.push(`const download_${step.id.replace(/[^a-zA-Z0-9]/g, '_')} = await page.waitForEvent('download')`)
        break
      case 'close-page':
        lines.push('await page.close()')
        break
    }
  }
  for (let i = start; i < lines.length; i++) lines[i] = '  ' + lines[i]
  lines.push('} finally {', '  await browser.close()', '}', '')
  return lines.join('\n')
}

export function recordingToBrowserCommands(recording: BrowserRecording): BrowserCommand[] {
  if (recording.version !== '1.0') throw new WorkflowError('Unsupported recorder version', 'INVALID_RECORDING')
  return recording.steps.map(
    (step) =>
      redactSensitive({
        operation: step.operation,
        ...(step.url ? { url: safeUrl(step.url) } : {}),
        ...(step.locator ? { locator: step.locator } : {}),
        ...(requiresValue(step)
          ? { value: '[REDACTED]' }
          : step.value !== undefined && !step.sensitive
            ? { value: step.value }
            : {}),
        options: { recorderStepId: step.id, ...(requiresValue(step) ? { replaySensitive: true } : {}) },
      }) as BrowserCommand,
  )
}
