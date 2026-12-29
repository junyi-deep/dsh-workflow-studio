import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { BrowserRecording } from '@dsh-workflow/core'
import { z } from 'zod'
import { browserGenerateSchema } from './schemas.js'
import type { ObservedPage, StudioServices } from './types.js'
import { forModel } from './copilot-context.js'
import { responseSignal } from './cancellation.js'
import { StudioError, unavailable } from './errors.js'
import { parseInput } from './validation.js'

const recording = browserGenerateSchema.shape.recording.unwrap()
const inputSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(8000),
  recording,
  selectedId: z.string().max(128).optional(),
  url: z.string().trim().max(4096).optional(),
  sessionId: z.string().max(200).optional(),
  explore: z.boolean().default(false),
  autoRepair: z.boolean().default(true),
  failure: z.number().int().positive().optional(),
})
const target = z.strictObject({
  kind: z.enum(['getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'locator']),
  value: z.string().trim().min(1).max(512),
  options: z.object({ name: z.string().max(180).optional(), exact: z.boolean().optional() }).optional(),
})
const step = z.object({
  id: z.string().trim().max(128).optional(),
  operation: z.enum([
    'navigate',
    'click',
    'double-click',
    'fill',
    'type',
    'check',
    'select',
    'scroll',
    'wait',
    'screenshot',
    'extract-text',
    'extract-elements',
  ]),
  url: z.string().max(4096).optional(),
  locator: target.optional(),
  sensitive: z.boolean().optional(),
  value: z.union([z.string().max(8192), z.number(), z.boolean()]).optional(),
})
const answer = z.union([
  z.object({ answer: z.string().trim().min(1).max(4000) }),
  z.object({
    name: z.string().trim().max(160).optional(),
    summary: z.string().trim().min(1).max(4000),
    steps: z.array(step).min(1).max(150),
  }),
])
const invalid = () =>
  new StudioError(502, 'INVALID_RECORDING_PROPOSAL', '助手生成的步骤不可用，请补充目标、网址或页面操作后重试。')
function address(url?: string) {
  if (!url || !URL.canParse(url)) return false
  const parsed = new URL(url)
  return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password
}

function proposal(data: Exclude<z.infer<typeof answer>, { answer: string }>, old: BrowserRecording) {
  const previous = new Map(old.steps.map((s) => [s.id, s]))
  const seen = new Set<string>()
  const steps = data.steps.map((entry) => {
    const { operation, value, locator, url } = entry
    const original = entry.id ? previous.get(entry.id) : undefined
    const id = original?.id ?? randomUUID()
    if (seen.has(id)) throw invalid()
    seen.add(id)
    const base = { id, operation, timestamp: original?.timestamp ?? new Date().toISOString() }
    if (operation === 'navigate') {
      if (!address(url)) throw invalid()
      return { ...base, url }
    }
    if (operation === 'screenshot') return base
    if (operation === 'scroll' || (operation === 'wait' && !locator)) {
      if (
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        Math.abs(value) > 30000 ||
        (operation === 'wait' && value < 0)
      )
        throw invalid()
      return { ...base, value }
    }
    if (!locator) throw invalid()
    if (operation === 'fill' || operation === 'type') {
      const sensitive = !!(original?.sensitive || entry.sensitive || value === '[REDACTED]')
      if (!sensitive && typeof value !== 'string') throw invalid()
      return { ...base, locator, ...(sensitive ? { sensitive: true, value: '[REDACTED]' } : { value }) }
    }
    if (operation === 'select' || operation === 'check') {
      if (typeof value !== (operation === 'check' ? 'boolean' : 'string')) throw invalid()
      return { ...base, locator, value }
    }
    return { ...base, locator }
  }) as BrowserRecording['steps']
  return {
    ...old,
    name: data.name || old.name || '浏览器自动化',
    initialUrl: steps[0]?.operation === 'navigate' ? steps[0].url : undefined,
    steps,
  }
}

export function registerRecordingAssistant(app: FastifyInstance, services: StudioServices) {
  app.post('/api/browser/recorder/assist', async (request, reply) => {
    const input = parseInput(inputSchema, request.body)
    const browser = services.browser
    const assistant = services.dsh?.copilot
    if (!assistant?.record) throw new StudioError(503, 'MODEL_REQUIRED', '请先在 DSH 连接可直接调用的模型。')
    if (!browser?.generate) throw unavailable('Browser recorder')
    if (input.recording.steps.length > 150)
      throw new StudioError(400, 'TOO_MANY_STEPS', '请先把录制拆分为不超过 150 步的脚本。')
    const signal = responseSignal(reply)
    const old = input.recording as BrowserRecording
    const goal = {
      prompt: input.prompt,
      selectedId: input.selectedId,
      failedStep: input.failure,
      startUrl: input.url || old.initialUrl,
      recording: {
        name: old.name,
        steps: old.steps.map(({ id, operation, locator, url, value, sensitive }) => ({
          id,
          operation,
          locator,
          url: operation === 'navigate' ? url : undefined,
          sensitive,
          value: ['type', 'fill'].includes(operation) ? '[REDACTED]' : value,
        })),
      },
    }
    async function design(page?: ObservedPage) {
      const context = forModel({ ...goal, page: page?.outline })
      if (JSON.stringify(context).length > 85000)
        throw new StudioError(400, 'CONTEXT_TOO_LARGE', '录制上下文过长，请缩短脚本后再试。')
      let feedback: unknown
      for (let attempt = 0; attempt <= 1; attempt++) {
        signal.throwIfAborted()
        let output
        try {
          output = await assistant!.record!({ context: { ...context, feedback }, signal })
        } catch {
          throw new StudioError(503, 'MODEL_FAILED', '模型暂时无法生成录制方案，请检查模型连接或重试。')
        }
        signal.throwIfAborted()
        const parsed = answer.safeParse(output)
        if (!parsed.success) {
          if (!input.autoRepair || attempt) throw invalid()
          feedback = '方案格式有误，请严格按约定返回完整录制，不能执行代码。'
          continue
        }
        const data = parsed.data
        if ('answer' in data) return { summary: data.answer }
        let result: BrowserRecording
        try {
          const draft = proposal(data, old)
          for (const item of draft.steps) {
            const previous = old.steps.find((s) => s.id === item.id)
            // Restore an unchanged non-secret entry locally. Never send its value to the model.
            if (
              previous &&
              previous.operation === item.operation &&
              ['fill', 'type'].includes(item.operation) &&
              !previous.sensitive &&
              item.value === '[REDACTED]' &&
              previous.locator?.kind === item.locator?.kind &&
              previous.locator?.value === item.locator?.value &&
              JSON.stringify(previous.locator?.options) === JSON.stringify(item.locator?.options)
            ) {
              item.value = previous.value
              delete item.sensitive
            }
          }
          result = ((await browser!.generate!({ recording: draft })) as { recording: BrowserRecording }).recording
        } catch {
          if (attempt || !input.autoRepair) throw invalid()
          feedback = '步骤存在无效的操作参数或定位器，请修正后返回完整方案。'
          continue
        }
        const check = await page?.check(result.steps)
        if (check?.missing.length && input.autoRepair && !attempt) {
          feedback = forModel({
            message: '以下步骤的定位器未唯一匹配当前页面。请依据已观察到的控件修复。',
            missing: check.missing,
            steps: data.steps,
          })
          continue
        }
        return {
          recording: result,
          summary: data.summary,
          check,
          retried: attempt > 0,
          controls: (page?.outline as { controls?: unknown[] } | undefined)?.controls?.length,
        }
      }
      throw invalid()
    }
    if (!input.explore) return design()
    if (!browser.observe) throw unavailable('Page inspection')
    if (!input.sessionId && !address(input.url))
      throw new StudioError(400, 'URL_REQUIRED', '请填写起始网址或先连接正在录制的页面。')
    try {
      return await browser.observe({ url: input.url, sessionId: input.sessionId, signal }, design)
    } catch (error) {
      if (error instanceof StudioError) throw error
      throw new StudioError(400, 'OBSERVATION_FAILED', '无法读取页面，请检查网址，或等当前标签页加载完成后再试。')
    }
  })
}
