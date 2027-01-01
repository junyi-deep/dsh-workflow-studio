import type { Locator, Page } from 'playwright'
import type { recordedField, recordedText } from '@dsh-workflow/shared'

// These adapters are also emitted verbatim in standalone Playwright scripts.
// Resolve a field in the same page task that validates its identity. Retaining
// the handle prevents the subsequent fill from retargeting a different node.
export async function fillRecorded(
  page: Page,
  resolveField: typeof recordedField,
  label: string,
  placeholder: string,
  value: string,
  timeout = 30000,
) {
  const deadline = Date.now() + timeout
  const field = await page.waitForFunction(resolveField, { label, placeholder }, { timeout, polling: 100 })
  try {
    const target = field.asElement()
    if (!target || Date.now() >= deadline) throw new Error('无法确定录制的输入框。')
    await target.fill(value, { timeout: Math.max(1, deadline - Date.now()) })
  } finally {
    await field.dispose()
  }
}

export async function extractRecorded(target: Locator, read: typeof recordedText, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const text = await target.evaluate(read, undefined, { timeout: Math.max(1, deadline - Date.now()) })
    if (text !== null) return text
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('等待页面结果超时。')
}
