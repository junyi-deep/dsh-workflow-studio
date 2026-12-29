import { stat, readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { NodeDefinition } from '@dsh-workflow/shared'
import { executeBrowserScript } from './script-node.js'
import type { BrowserOperation, CodeExecutionAdapter } from './adapters.js'
import { NodeUnavailableError, NodeWaitError, TimeoutError, WorkflowError, CancellationError } from './errors.js'
import { nodeCatalog } from './catalog.js'
import { requestBody, requestHeaders } from './http.js'
import { Registry } from './registry.js'
import { assertSafeUrl, resolveConfinedPath } from './security.js'
import {
  normalizeNodeType,
  type NodeContext,
  type NodeExecutionResult,
  type NodeExecutor,
  type RegistryOptions,
} from './types.js'

const inputPort = { name: 'default', type: 'any', required: false }
const outputPort = { name: 'default', type: 'any' }
function definition(
  type: string,
  name: string,
  category: string,
  overrides: Partial<NodeDefinition> = {},
): NodeDefinition {
  return {
    type,
    name,
    category,
    version: '1.0.0',
    inputs: [inputPort],
    outputs: [outputPort],
    ...nodeCatalog(type, name),
    risk: 'low',
    available: true,
    ...overrides,
  }
}
function executor(
  nodeDefinition: NodeDefinition,
  execute: (context: NodeContext) => Promise<NodeExecutionResult> | NodeExecutionResult,
): NodeExecutor {
  return { definition: nodeDefinition, execute: async (context) => execute(context) }
}
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
function promptText(value: unknown): string {
  return value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value ?? '')
}
function requireArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new WorkflowError('Expected an array input', 'INVALID_NODE_INPUT')
  return value
}
function abortError(): CancellationError {
  return new CancellationError()
}

function triggerExecutors(): NodeExecutor[] {
  const triggers: Array<[string, string]> = [
    ['manual-trigger', 'Manual Trigger'],
    ['schedule-trigger', 'Schedule Trigger'],
    ['webhook-trigger', 'Webhook Trigger'],
    ['interval-trigger', 'Interval Trigger'],
    ['event-trigger', 'Event Trigger'],
    ['file-trigger', 'File Trigger'],
  ]
  return triggers.map(([type, name]) =>
    executor(
      definition(type, name, 'trigger', { inputs: [], outputs: [{ name: 'default', type: 'trigger' }] }),
      (context) => ({
        output: context.input ?? { triggeredAt: new Date().toISOString() },
      }),
    ),
  )
}

function logicExecutors(): NodeExecutor[] {
  return [
    executor(
      definition('if', 'IF', 'logic', {
        outputs: [
          { name: 'true', type: 'any' },
          { name: 'false', type: 'any' },
        ],
      }),
      (context) => {
        const condition = String(context.config.condition ?? 'false')
        const result = Boolean(context.evaluate(condition))
        return { output: context.input, branches: [result ? 'true' : 'false'] }
      },
    ),
    executor(
      definition('switch', 'Switch', 'logic', {
        outputs: [
          { name: 'default', type: 'any' },
          ...Array.from({ length: 20 }, (_, i) => ({ name: `case${i}`, type: 'any' })),
        ],
      }),
      (context) => {
        const value = context.config.value ? context.evaluate(String(context.config.value)) : context.input
        const cases = Array.isArray(context.config.cases) ? context.config.cases : []
        let branch = 'default'
        for (let index = 0; index < cases.length; index++) {
          const item = asRecord(cases[index])
          if (
            (Object.hasOwn(item, 'value') && Object.is(value, item.value)) ||
            (item.when && context.evaluate(String(item.when), { value }))
          ) {
            branch = String(item.branch ?? `case${index}`)
            break
          }
        }
        return { output: context.input, branches: [branch] }
      },
    ),
    executor(
      definition('loop', 'Loop', 'logic', {
        inputs: [
          { ...inputPort, type: 'array' },
          { name: 'next', type: 'any', required: false },
        ],
        outputs: [
          { name: 'loop', type: 'object' },
          { name: 'done', type: 'object' },
        ],
      }),
      (context) => {
        const previous = asRecord(context.inputs.__loop)
        const items =
          context.iteration === 0
            ? requireArray(context.config.items ? context.render(context.config.items) : context.input)
            : requireArray(previous.items)
        const control = asRecord(context.input).__loopControl
        const results =
          context.iteration === 0
            ? []
            : [...(Array.isArray(previous.results) ? previous.results : []), context.input]
        if (control === 'break')
          return {
            output: {
              items,
              results: Array.isArray(previous.results) ? previous.results : [],
              iterations: context.iteration,
              done: true,
            },
            branches: ['done'],
          }
        if (context.iteration >= context.maxLoopIterations && context.iteration < items.length)
          throw new WorkflowError(`Loop exceeded ${context.maxLoopIterations} iterations`, 'LOOP_LIMIT')
        if (context.iteration >= items.length)
          return { output: { items, results, iterations: items.length, done: true }, branches: ['done'] }
        return {
          output: {
            item: items[context.iteration],
            index: context.iteration,
            iteration: context.iteration,
            total: items.length,
            items,
            results,
            done: false,
          },
          branches: ['loop'],
        }
      },
    ),
    executor(
      definition('while', 'While', 'logic', {
        inputs: [inputPort, { name: 'next', type: 'any', required: false }],
        outputs: [
          { name: 'loop', type: 'any' },
          { name: 'done', type: 'any' },
        ],
      }),
      (context) => {
        if (asRecord(context.input).__loopControl === 'break')
          return { output: { iteration: context.iteration, done: true }, branches: ['done'] }
        const passed = context.iteration === 0 || asRecord(context.input).__loopControl !== 'break'
        const condition =
          passed &&
          Boolean(context.evaluate(String(context.config.condition ?? 'false'), { iteration: context.iteration }))
        if (condition && context.iteration >= context.maxLoopIterations)
          throw new WorkflowError(`While exceeded ${context.maxLoopIterations} iterations`, 'LOOP_LIMIT')
        return condition
          ? { output: { value: context.input, iteration: context.iteration, done: false }, branches: ['loop'] }
          : { output: { value: context.input, iterations: context.iteration, done: true }, branches: ['done'] }
      },
    ),
    executor(
      definition('for', 'For', 'logic', {
        inputs: [inputPort, { name: 'next', type: 'any', required: false }],
        outputs: [
          { name: 'loop', type: 'any' },
          { name: 'done', type: 'any' },
        ],
      }),
      (context) => {
        const count = Number(context.config.count ?? 0)
        if (!Number.isInteger(count) || count < 0)
          throw new WorkflowError('For count must be a non-negative integer', 'INVALID_NODE_CONFIG')
        if (asRecord(context.input).__loopControl === 'break')
          return { output: { iterations: context.iteration, done: true }, branches: ['done'] }
        if (context.iteration >= context.maxLoopIterations && context.iteration < count)
          throw new WorkflowError(`For exceeded ${context.maxLoopIterations} iterations`, 'LOOP_LIMIT')
        return context.iteration < count
          ? {
              output: {
                value: context.input,
                index: context.iteration,
                iteration: context.iteration,
                count,
                done: false,
              },
              branches: ['loop'],
            }
          : { output: { iterations: count, done: true }, branches: ['done'] }
      },
    ),
    executor(definition('break', 'Break', 'logic'), (context) => ({
      output: { __loopControl: 'break', value: context.input },
    })),
    executor(definition('continue', 'Continue', 'logic'), (context) => ({
      output: { __loopControl: 'continue', value: context.input },
    })),
    executor(definition('merge', 'Merge', 'logic'), (context) => {
      const values = Object.values(
        context.node.bindings?.inputs?.length ? asRecord(context.input) : context.inputs,
      ).filter((value) => value !== undefined)
      return {
        output:
          context.config.mode === 'object'
            ? Object.assign({}, ...values.map(asRecord))
            : values.flatMap((value) => (Array.isArray(value) ? value : [value])),
      }
    }),
    executor(definition('join', 'Join', 'control'), (context) => ({
      output: context.node.bindings?.inputs?.length ? context.input : context.inputs,
    })),
    executor(definition('parallel', 'Parallel', 'control'), (context) => ({ output: context.input })),
    executor(
      definition('filter', 'Filter', 'logic', {
        inputs: [{ ...inputPort, type: 'array' }],
        outputs: [{ name: 'default', type: 'array' }],
      }),
      (context) => {
        const condition = String(context.config.condition ?? 'true')
        return {
          output: requireArray(context.input).filter((item, index) =>
            Boolean(context.evaluate(condition, { item, index })),
          ),
        }
      },
    ),
    executor(
      definition('map', 'Map', 'logic', {
        inputs: [{ ...inputPort, type: 'array' }],
        outputs: [{ name: 'default', type: 'array' }],
      }),
      (context) => {
        const expression = String(context.config.expression ?? 'item')
        return {
          output: requireArray(context.input).map((item, index) => context.evaluate(expression, { item, index })),
        }
      },
    ),
    executor(definition('delay', 'Delay', 'logic'), async (context) => {
      const ms = Number(context.config.ms ?? 0)
      if (!Number.isFinite(ms) || ms < 0 || ms > 86_400_000)
        throw new WorkflowError('Invalid delay', 'INVALID_NODE_CONFIG')
      await context.sleep(ms)
      return { output: context.input }
    }),
    executor(definition('wait', 'Wait', 'control'), async (context) => {
      if (context.config.until) {
        const remaining = Date.parse(String(context.render(context.config.until))) - Date.now()
        if (!Number.isFinite(remaining)) throw new WorkflowError('Invalid wait time', 'INVALID_NODE_CONFIG')
        if (remaining > 0) await context.sleep(remaining)
        return { output: context.input }
      }
      const key = String(context.config.key ?? context.node.id)
      const value = context.storage.getExecutionArtifact(
        context.runId,
        `wait:${key}`,
        context.storage.getNodeRunByActivation(context.runId, context.node.id, context.activationKey)?.id,
      )
      if (value == null) throw new NodeWaitError(`Waiting for external signal "${key}"`, key)
      return { output: { input: context.input, signal: value } }
    }),
    executor(definition('end', 'End', 'control'), (context) => ({ output: context.input })),
    executor(definition('error-handler', 'Error Handler', 'control'), (context) => ({
      output: { handled: true, error: context.input },
    })),
    executor(
      definition('human-approval', 'Human Approval', 'control', {
        risk: 'high',
        outputs: [
          { name: 'approved', type: 'any' },
          { name: 'rejected', type: 'any' },
        ],
      }),
      (context) => {
        const key = `approval:${context.activationKey}:${context.node.id}`
        const decision = context.storage.getArtifact<{ approved: boolean; comment?: string }>(context.runId, key)
        if (!decision) throw new NodeWaitError('Waiting for human approval', key)
        return {
          output: { input: context.input, approval: decision },
          branches: [decision.approved ? 'approved' : 'rejected'],
        }
      },
    ),
  ]
}

function parseCsv(text: string, delimiter = ','): Array<Record<string, string>> {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"'
        i++
      } else if (char === '"') quoted = false
      else field += char
    } else if (char === '"') quoted = true
    else if (char === delimiter) {
      row.push(field)
      field = ''
    } else if (char === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (char !== '\r') field += char
  }
  if (field || row.length) {
    row.push(field)
    rows.push(row)
  }
  if (quoted) throw new WorkflowError('Unclosed CSV quote', 'INVALID_CSV')
  const [headers = [], ...records] = rows
  return records
    .filter((record) => record.some((cell) => cell !== ''))
    .map((record) => Object.fromEntries(headers.map((header, index) => [header, record[index] ?? ''])))
}

function csvCell(value: unknown, delimiter: string): string {
  const text = value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value)
  return text.includes(delimiter) || /["\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function dataExecutors(dataDirectory: string): NodeExecutor[] {
  return [
    executor(definition('json', 'JSON', 'data'), (context) => {
      if (context.config.operation === 'stringify')
        return { output: JSON.stringify(context.input, null, Number(context.config.space ?? 0)) }
      if (typeof context.input !== 'string') return { output: context.input }
      try {
        return { output: JSON.parse(context.input) }
      } catch {
        throw new WorkflowError('Invalid JSON input', 'INVALID_JSON')
      }
    }),
    executor(definition('csv', 'CSV', 'data', { outputs: [{ name: 'default', type: 'json' }] }), (context) => {
      if (context.config.operation === 'stringify') {
        const records = requireArray(context.input).map(asRecord)
        const headers = Array.isArray(context.config.headers)
          ? context.config.headers.map(String)
          : [...new Set(records.flatMap(Object.keys))]
        const delimiter = String(context.config.delimiter ?? ',')
        return {
          output: [
            headers.map((v) => csvCell(v, delimiter)).join(delimiter),
            ...records.map((record) =>
              headers.map((header) => csvCell(record[header], delimiter)).join(delimiter),
            ),
          ].join('\n'),
        }
      }
      return { output: parseCsv(String(context.input ?? ''), String(context.config.delimiter ?? ',')) }
    }),
    executor(definition('template', 'Template', 'data'), (context) => ({
      output: context.render(context.config.template ?? context.input),
    })),
    executor(definition('knowledge-search', 'Local Knowledge Search', 'data'), async (context) => {
      const config = asRecord(context.render(context.config))
      let documents: unknown[]
      if (Array.isArray(config.documents)) documents = config.documents
      else {
        const filename = await resolveConfinedPath(dataDirectory, String(config.path ?? ''))
        if ((await stat(filename)).size > 10_000_000)
          throw new WorkflowError('Knowledge source exceeds 10 MB', 'KNOWLEDGE_SOURCE_TOO_LARGE')
        const source = await readFile(filename, 'utf8')
        if (Buffer.byteLength(source) > 10_000_000)
          throw new WorkflowError('Knowledge source exceeds 10 MB', 'KNOWLEDGE_SOURCE_TOO_LARGE')
        if (filename.endsWith('.json')) {
          const parsed = JSON.parse(source) as unknown
          documents = Array.isArray(parsed) ? parsed : [parsed]
        } else
          documents = source
            .split(/\n\s*\n/)
            .filter((section) => section.trim())
            .map((text, index) => ({ id: `section-${index + 1}`, text }))
      }
      const query = String(config.query ?? context.input ?? '').trim()
      const terms = query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []
      if (!terms.length) throw new WorkflowError('A non-empty knowledge query is required', 'INVALID_NODE_INPUT')
      const limit = Math.max(1, Math.min(100, Number(config.limit ?? 5)))
      const results = documents
        .map((document, index) => {
          const text =
            typeof document === 'string'
              ? document
              : String(asRecord(document).text ?? asRecord(document).content ?? JSON.stringify(document))
          const haystack = text.toLowerCase()
          const matched = terms.filter((term) => haystack.includes(term))
          const score =
            matched.reduce((total, term) => total + (haystack.split(term).length - 1), 0) /
            Math.max(1, terms.length)
          return {
            id: String(asRecord(document).id ?? `document-${index + 1}`),
            score,
            matchedTerms: matched,
            text,
            metadata: asRecord(document).metadata,
          }
        })
        .filter((result) => result.score > 0)
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
        .slice(0, limit)
      return { output: { query, total: results.length, results } }
    }),
    executor(definition('data-transform', 'Data Transform', 'data'), (context) => {
      let value = context.input
      const operations = Array.isArray(context.config.operations) ? context.config.operations : []
      for (const operationValue of operations) {
        const operation = asRecord(operationValue)
        if (operation.type === 'pick')
          value = Object.fromEntries(
            (operation.fields as string[])
              .filter((field) => field in asRecord(value))
              .map((field) => [field, asRecord(value)[field]]),
          )
        else if (operation.type === 'omit')
          value = Object.fromEntries(
            Object.entries(asRecord(value)).filter(([key]) => !(operation.fields as string[]).includes(key)),
          )
        else if (operation.type === 'set')
          value = { ...asRecord(value), [String(operation.field)]: context.render(operation.value) }
        else if (operation.type === 'expression') value = context.evaluate(String(operation.expression), { value })
        else
          throw new WorkflowError(`Unknown transform operation ${String(operation.type)}`, 'INVALID_NODE_CONFIG')
      }
      return { output: value }
    }),
    executor(
      definition('file-read', 'File Read', 'data', {
        risk: 'medium',
        outputs: [{ name: 'default', type: 'string' }],
      }),
      async (context) => {
        const filename = await resolveConfinedPath(dataDirectory, String(context.config.path ?? ''))
        if ((await stat(filename)).size > 10_000_000)
          throw new WorkflowError('File exceeds 10 MB', 'FILE_TOO_LARGE')
        const data = await readFile(filename, context.config.encoding === 'base64' ? null : 'utf8')
        return { output: context.config.encoding === 'base64' ? data.toString('base64') : data.toString() }
      },
    ),
    executor(definition('file-write', 'File Write', 'data', { risk: 'medium' }), async (context) => {
      const filename = await resolveConfinedPath(dataDirectory, String(context.config.path ?? ''), true)
      await mkdir(path.dirname(filename), { recursive: true })
      const content = typeof context.input === 'string' ? context.input : JSON.stringify(context.input, null, 2)
      await writeFile(filename, content, { encoding: 'utf8', flag: context.config.append ? 'a' : 'w' })
      return { output: { path: String(context.config.path), bytes: Buffer.byteLength(content) } }
    }),
    executor(definition('sqlite', 'SQLite', 'data', { risk: 'medium' }), async (context) => {
      const filename = await resolveConfinedPath(
        dataDirectory,
        String(context.config.path ?? ''),
        Boolean(context.config.write),
      )
      const query = String(context.config.query ?? '')
      const write = Boolean(context.config.write)
      if (!write && !/^\s*(SELECT|WITH|PRAGMA\s+table_info)/i.test(query))
        throw new WorkflowError('Read-only SQLite nodes only allow SELECT/WITH queries', 'SQL_NOT_ALLOWED')
      // Keep SQL static. Only the positional values are templates and SQLite binds them separately.
      const parameters = requireArray(context.render(context.config.parameters ?? [])).map((value, index) => {
        if (value === null || typeof value === 'string' || typeof value === 'bigint') return value
        if (typeof value === 'number' && Number.isFinite(value)) return value
        if (typeof value === 'boolean') return Number(value)
        throw new WorkflowError(`SQLite 绑定参数 ${index + 1} 必须为文本、数值、布尔值或 null`, 'INVALID_NODE_INPUT')
      })
      const db = new DatabaseSync(filename, { readOnly: !write })
      try {
        if (write) {
          if (!/^\s*(?:WITH|SELECT|INSERT|DELETE|UPDATE|REPLACE|CREATE|ALTER|DROP)\b/i.test(query))
            throw new WorkflowError('Unsafe SQLite statement', 'SQL_NOT_ALLOWED')
          return { output: db.prepare(query).run(...parameters) }
        }
        const rows = db.prepare(query).iterate(...parameters)
        const output = []
        for (const row of rows) {
          output.push(row)
          if (output.length >= Number(context.config.limit ?? 1000)) break
        }
        return { output }
      } finally {
        db.close()
      }
    }),
    executor(definition('subworkflow', 'Subworkflow', 'control', { risk: 'medium' }), async (context) => {
      if (!context.adapters.subworkflow)
        throw new NodeUnavailableError('subworkflow', 'WorkflowEngine subworkflow port was not injected')
      const maxDepth = context.workflow.settings.maxSubworkflowDepth
      if (context.depth >= maxDepth)
        throw new WorkflowError(`Subworkflow depth limit ${maxDepth} exceeded`, 'SUBWORKFLOW_DEPTH_LIMIT')
      const workflowId = String(context.config.workflowId ?? '')
      if (workflowId === context.workflowId)
        throw new WorkflowError('Direct subworkflow recursion is not allowed', 'SUBWORKFLOW_RECURSION')
      const mappedInput = context.config.input === undefined ? context.input : context.render(context.config.input)
      const result = await context.adapters.subworkflow(
        workflowId,
        mappedInput,
        context.depth + 1,
        context.runId,
        context.signal,
      )
      if (result.state !== 'SUCCESS')
        throw new WorkflowError(
          `Subworkflow ${result.id} ended as ${result.state}: ${result.error ?? ''}`,
          'SUBWORKFLOW_FAILED',
        )
      return {
        output:
          context.config.output === undefined
            ? result.output
            : context.render(context.config.output, { subworkflow: result.output }),
      }
    }),
  ]
}

async function readLimitedBody(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new WorkflowError(`HTTP response exceeds ${maxBytes} bytes`, 'RESPONSE_TOO_LARGE')
    }
    chunks.push(value)
  }
  const merged = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

function integrationExecutors(options: RegistryOptions): NodeExecutor[] {
  const adapters = options.adapters ?? {}
  const result: NodeExecutor[] = [
    executor(
      definition('http', 'HTTP Request', 'integration', {
        risk: 'medium',
        outputs: [{ name: 'default', type: 'object' }],
      }),
      async (context) => {
        let method = String(context.config.method ?? 'GET').toUpperCase()
        let url = await assertSafeUrl(String(context.render(context.config.url ?? '')), options.http)
        for (const [key, value] of Object.entries(asRecord(context.config.query)))
          url.searchParams.set(key, String(context.render(value)))
        // Query parameters can change URL spelling but never its origin; validate the final URL too.
        url = await assertSafeUrl(url, options.http)
        const headers = await requestHeaders(context)
        let body = ['GET', 'HEAD'].includes(method) ? undefined : requestBody(context, headers)
        let response: Response | undefined
        for (let redirects = 0; redirects <= 5; redirects++) {
          response = await fetch(url, { method, headers, body, redirect: 'manual', signal: context.signal })
          if (![301, 302, 303, 307, 308].includes(response.status)) break
          if (redirects === 5) throw new WorkflowError('Too many HTTP redirects', 'TOO_MANY_REDIRECTS')
          const location = response.headers.get('location')
          if (!location) throw new WorkflowError('Redirect has no Location header', 'INVALID_REDIRECT')
          await response.body?.cancel()
          const destination = await assertSafeUrl(new URL(location, url), options.http)
          if (
            destination.origin !== url.origin &&
            (context.config.credentialId ||
              Object.keys(asRecord(context.config.headers)).length ||
              body !== undefined)
          )
            throw new WorkflowError('禁止将凭据、请求头或正文转发到其他来源', 'UNSAFE_REDIRECT')
          if (
            (response.status === 303 && method !== 'HEAD') ||
            ([301, 302].includes(response.status) && method === 'POST')
          ) {
            method = 'GET'
            body = undefined
            headers.delete('content-type')
          }
          url = destination
        }
        const text = await readLimitedBody(response!, options.http?.maxResponseBytes ?? 5_000_000)
        const contentType = response!.headers.get('content-type') ?? ''
        let responseBody: unknown = text
        if (contentType.includes('json') && text) {
          try {
            responseBody = JSON.parse(text)
          } catch {
            /* Preserve malformed JSON as text. */
          }
        }
        if (context.config.failOnStatus !== false && !response!.ok)
          throw new WorkflowError(`HTTP ${response!.status}: ${text.slice(0, 500)}`, 'HTTP_STATUS_ERROR')
        return {
          output: {
            status: response!.status,
            ok: response!.ok,
            headers: Object.fromEntries(response!.headers),
            body: responseBody,
            url: url.toString(),
          },
        }
      },
    ),
    executor(
      definition('model', 'Model', 'ai', {
        risk: 'medium',
        outputs: [{ name: 'default', type: 'json' }],
        available: !!adapters.model,
        unavailableReason: adapters.model ? undefined : 'Inject a ModelAdapter to enable model execution',
      }),
      async (context) => {
        if (!adapters.model) throw new NodeUnavailableError('model', 'ModelAdapter is required')
        const rendered = context.render(context.config)
        const config = asRecord(rendered)
        const response = await adapters.model.generate({
          runId: context.runId,
          nodeId: context.node.id,
          signal: context.signal,
          input: {
            provider: config.provider as string | undefined,
            model: String(config.model ?? ''),
            systemPrompt: config.systemPrompt == null ? undefined : promptText(config.systemPrompt),
            userPrompt: promptText(config.userPrompt ?? context.input),
            parameters: {
              ...asRecord(config.parameters),
              ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
              ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
            },
            outputFormat: config.outputFormat === 'json' ? 'json' : 'text',
          },
        })
        return { output: response.output, tokens: response.tokens }
      },
    ),
    executor(
      definition('ai-decision', 'AI Decision', 'ai', {
        risk: 'medium',
        outputs: [{ name: 'default', type: 'object' }],
        available: !!adapters.model,
        unavailableReason: adapters.model ? undefined : 'Inject a ModelAdapter to enable AI decisions',
      }),
      async (context) => {
        if (!adapters.model) throw new NodeUnavailableError('ai-decision', 'ModelAdapter is required')
        const config = asRecord(context.render(context.config))
        const response = await adapters.model.generate({
          runId: context.runId,
          nodeId: context.node.id,
          signal: context.signal,
          input: {
            provider: config.provider as string | undefined,
            model: String(config.model ?? ''),
            systemPrompt: String(
              config.systemPrompt ??
                'Evaluate the natural-language rule. Return JSON with decision (boolean or string), reason (string), and confidence (number from 0 to 1). Do not execute tools or workflows.',
            ),
            userPrompt: `Rule: ${String(config.rule ?? '')}\nInput: ${JSON.stringify(context.input)}\n${String(config.prompt ?? '')}`,
            parameters: {
              ...asRecord(config.parameters),
              ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
              ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
            },
            outputFormat: 'json',
          },
        })
        const decision = asRecord(response.output)
        if (
          !['boolean', 'string'].includes(typeof decision.decision) ||
          typeof decision.reason !== 'string' ||
          typeof decision.confidence !== 'number' ||
          decision.confidence < 0 ||
          decision.confidence > 1
        ) {
          throw new WorkflowError(
            'AI decision must contain decision, reason, and a confidence between 0 and 1',
            'INVALID_AI_DECISION',
          )
        }
        return {
          output: { decision: decision.decision, reason: decision.reason, confidence: decision.confidence },
          tokens: response.tokens,
        }
      },
    ),
    executor(
      definition('agent', 'Agent', 'ai', {
        risk: 'high',
        available: !!adapters.agent,
        unavailableReason: adapters.agent ? undefined : 'Inject an AgentAdapter to enable agent execution',
      }),
      async (context) => {
        if (!adapters.agent) throw new NodeUnavailableError('agent', 'AgentAdapter is required')
        const config = asRecord(context.render(context.config))
        const parentId = config.parentId
          ? String(config.parentId)
          : await adapters.workspaceParent?.(context.workflowId, context.workflow, context.signal)
        const response = await adapters.agent.run({
          runId: context.runId,
          nodeId: context.node.id,
          signal: context.signal,
          input: {
            ...(parentId ? { parentId } : {}),
            agent: String(config.agent ?? ''),
            model: config.model as string | undefined,
            prompt: promptText(config.prompt ?? context.input),
            tools: config.tools as string[] | undefined,
            skills: config.skills as string[] | undefined,
            maxTurns: Number(config.maxTurns ?? 10),
          },
        })
        return { output: response.output, tokens: response.tokens }
      },
    ),
    executor(
      definition('skill', 'Skill', 'ai', {
        risk: 'high',
        available: !!adapters.skill,
        unavailableReason: adapters.skill ? undefined : 'Inject a SkillAdapter to enable skill execution',
      }),
      async (context) => {
        if (!adapters.skill) throw new NodeUnavailableError('skill', 'SkillAdapter is required')
        const config = asRecord(context.render(context.config))
        const parentId = config.parentId
          ? String(config.parentId)
          : await adapters.workspaceParent?.(context.workflowId, context.workflow, context.signal)
        return {
          output: await adapters.skill.execute({
            runId: context.runId,
            nodeId: context.node.id,
            signal: context.signal,
            input: {
              ...(parentId ? { parentId } : {}),
              skill: String(config.skill ?? ''),
              parameters: asRecord(config.parameters),
            },
          }),
        }
      },
    ),
  ]
  const operations: BrowserOperation[] = [
    'open',
    'navigate',
    'click',
    'double-click',
    'type',
    'fill',
    'select',
    'check',
    'wait',
    'screenshot',
    'extract-text',
    'extract-elements',
    'evaluate',
    'scroll',
    'upload-file',
    'download-file',
    'close-page',
  ]
  result.push(
    executor(
      definition('browser-script', '浏览器脚本', 'browser', {
        risk: 'high',
        outputs: [{ name: 'default', type: 'object' }],
        available: !!adapters.browser,
        unavailableReason: adapters.browser ? undefined : '当前未连接浏览器执行服务',
      }),
      (context) => executeBrowserScript(context, adapters.browser),
    ),
    executor(
      definition('browser', 'Browser', 'browser', {
        risk: 'high',
        outputs: [{ name: 'default', type: 'object' }],
        available: !!adapters.browser,
        unavailableReason: adapters.browser
          ? undefined
          : 'Inject a DSH/Playwright BrowserAdapter to enable browser execution',
      }),
      async (context) => {
        if (!adapters.browser) throw new NodeUnavailableError('browser', 'BrowserAdapter is required')
        const config = await browserConfig(context)
        return {
          output: await adapters.browser.execute({
            runId: context.runId,
            nodeId: context.node.id,
            signal: context.signal,
            input: { ...config, operation: String(config.operation ?? 'open') as BrowserOperation },
          }),
        }
      },
    ),
  )
  for (const operation of operations) {
    result.push(
      executor(
        definition(`browser-${operation}`, `Browser ${operation}`, 'browser', {
          risk: 'high',
          outputs: [{ name: 'default', type: 'object' }],
          available: !!adapters.browser,
          unavailableReason: adapters.browser
            ? undefined
            : 'Inject a DSH/Playwright BrowserAdapter to enable browser execution',
        }),
        async (context) => {
          if (!adapters.browser)
            throw new NodeUnavailableError(`browser-${operation}`, 'BrowserAdapter is required')
          const config = await browserConfig(context)
          return {
            output: await adapters.browser!.execute({
              runId: context.runId,
              nodeId: context.node.id,
              signal: context.signal,
              input: { ...config, operation },
            }),
          }
        },
      ),
    )
  }
  const codeLanguages = [
    ['javascript', adapters.code],
    ['typescript', adapters.code],
    ['python', adapters.code],
  ] as const
  for (const [language, code] of codeLanguages) {
    result.push(
      executor(
        definition(`code-${language}`, `${language} Code`, 'code', {
          risk: 'high',
          available: !!code,
          unavailableReason: code
            ? undefined
            : 'Inject an OS-sandboxed CodeExecutionAdapter; core does not pretend process spawning alone is a security boundary',
        }),
        async (context) => {
          if (!code)
            throw new NodeUnavailableError(`code-${language}`, 'A sandboxed CodeExecutionAdapter is required')
          return { output: await executeIsolatedCode(code, language, context) }
        },
      ),
    )
  }
  return result
}

async function browserConfig(context: NodeContext) {
  const config = asRecord(context.render(context.config))
  const operation = context.node.type === 'browser' ? config.operation : context.node.type.slice(8)
  if (operation === 'fill' || operation === 'type') {
    if (config.credentialId) {
      const secret = await context.getCredential(String(config.credentialId))
      const field = String(
        config.credentialField ||
          ['password', 'value', 'token', 'apiKey', 'accessToken'].find((k) => typeof secret[k] === 'string') ||
          '',
      )
      if (!field || typeof secret[field] !== 'string')
        throw new WorkflowError('请选择有效的凭据字段', 'INVALID_CREDENTIAL_FIELD')
      config.value = secret[field]
      // A later page or extraction can echo this value, including its
      // URL-encoded form. Give direct browser steps the same session
      // redaction as a credential-bound recorded script.
      config.options = { ...asRecord(config.options), replaySensitive: true }
    } else if (config.value === '[REDACTED]')
      throw new WorkflowError('此步骤需要绑定凭据', 'REPLAY_SECRET_REQUIRED')
  }
  return config
}

async function executeIsolatedCode(
  adapter: CodeExecutionAdapter,
  language: 'javascript' | 'typescript' | 'python',
  context: NodeContext,
): Promise<unknown> {
  return adapter.execute({
    language,
    code: String(context.config.code ?? ''),
    input: context.input,
    timeoutMs: context.node.timeoutMs,
    memoryMb: Number(context.config.memoryMb ?? 128),
    signal: context.signal,
  })
}

export function createDefaultRegistry(options: RegistryOptions = {}): Registry {
  const registry = new Registry(options.adapters ?? {})
  const dataDirectory = path.resolve(options.dataDirectory ?? path.join(process.cwd(), '.dsh-workflow-data'))
  for (const item of [
    ...triggerExecutors(),
    ...logicExecutors(),
    ...dataExecutors(dataDirectory),
    ...integrationExecutors(options),
  ])
    registry.register(item)
  return registry
}

export function isTimeoutError(error: unknown): boolean {
  return error instanceof TimeoutError || (error instanceof Error && error.name === 'TimeoutError')
}
export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError()
}
