import { describe, expect, it } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  CredentialCipher,
  NodeUnavailableError,
  Storage,
  WorkflowEngine,
  assertSafeUrl,
  createDefaultRegistry,
  evaluateExpression,
  generatePlaywrightScript,
  redactSensitive,
  resolveConfinedPath,
  validateWorkflow,
} from '../src/index.js'
import { customExecutor, edge, node, workflow } from './helpers.js'

describe('validation and expressions', () => {
  it('rejects orphan nodes and ordinary cycles but accepts explicit loop back edges', () => {
    const cycle = workflow([node('a', 'map'), node('b', 'map')], [edge('ab', 'a', 'b'), edge('ba', 'b', 'a')])
    expect(validateWorkflow(cycle).errors.map((error) => error.code)).toContain('DAG_CYCLE')
    const orphan = workflow([node('a', 'manual-trigger'), node('b', 'end')], [])
    expect(validateWorkflow(orphan).errors.map((error) => error.code)).toContain('ORPHAN_NODE')
    const loop = workflow(
      [node('start', 'manual-trigger'), node('loop', 'loop'), node('body', 'map'), node('end', 'end')],
      [
        edge('a', 'start', 'loop'),
        edge('b', 'loop', 'body', 'loop'),
        edge('c', 'body', 'loop', 'default', 'next'),
        edge('d', 'loop', 'end', 'done'),
      ],
    )
    expect(validateWorkflow(loop).valid).toBe(true)
  })

  it('checks port compatibility statically and validates actual runtime values', async () => {
    const registry = createDefaultRegistry()
    const invalid = workflow(
      [node('source', 'file-read', { path: 'data.txt' }), node('target', 'map')],
      [edge('bad', 'source', 'target')],
    )
    expect(validateWorkflow(invalid, registry).errors.map((error) => error.code)).toContain('PORT_TYPE_MISMATCH')

    registry.register(customExecutor('dynamic-value', () => ({ output: 'not-an-array' })))
    const storage = new Storage(':memory:')
    const engine = new WorkflowEngine(storage, registry)
    const saved = engine.saveWorkflow(
      workflow([node('source', 'dynamic-value'), node('target', 'map')], [edge('edge', 'source', 'target')]),
    )
    const run = await engine.runWorkflow(saved.id)
    expect(run.state).toBe('FAILED')
    expect(run.nodes.find((item) => item.nodeId === 'source')?.error).toContain('requires array')
    storage.close()
  })

  it('evaluates documented operators without eval or prototype access', () => {
    expect(evaluateExpression('score >= 3 AND CONTAINS(name, "ok")', { score: 4, name: 'ok-value' })).toBe(true)
    expect(evaluateExpression('NOT EXISTS(missing)', {})).toBe(true)
    expect(evaluateExpression('MATCHES(value, "^a+$")', { value: 'aaa' })).toBe(true)
    expect(() => evaluateExpression('value.constructor', { value: {} })).toThrow()
    expect(() => evaluateExpression('process.exit()', {})).toThrow()
  })
})

describe('credentials and redaction', () => {
  it('encrypts with AES-256-GCM and authenticates decryption', () => {
    const cipher = new CredentialCipher('a-test-master-key-with-enough-length')
    const encrypted = cipher.encrypt({ token: 'secret-value' })
    expect(encrypted).not.toContain('secret-value')
    expect(cipher.decrypt(encrypted)).toEqual({ token: 'secret-value' })
    expect(() => cipher.decrypt(encrypted.replace(/.$/, encrypted.endsWith('A') ? 'B' : 'A'))).toThrow()
  })

  it('recursively redacts persisted input, output, and logs', () => {
    const storage = new Storage(':memory:', { masterKey: 'a-test-master-key-with-enough-length' })
    const credential = storage.saveCredential({
      name: 'api',
      type: 'api-key',
      fields: { apiKey: 'very-secret-123', nested: { password: 'pass-456' } },
    })
    storage.getCredential(credential.id, true)
    const saved = storage.createWorkflow(workflow([node('only', 'manual-trigger')], []))
    const run = storage.createRun(saved.id, { token: 'very-secret-123' })
    const log = storage.log(run.id, 'info', 'token very-secret-123', {
      authorization: 'Bearer abc',
      nested: [{ cookie: 'x=y' }],
      text: 'very-secret-123',
    })
    expect(log.message).not.toContain('very-secret-123')
    expect(log.data).toEqual({
      authorization: '[REDACTED]',
      nested: [{ cookie: '[REDACTED]' }],
      text: '[REDACTED]',
    })
    expect(storage.getRun(run.id)?.input).toEqual({ token: '[REDACTED]' })
    storage.close()
  })

  it('redacts nested keys and exact secret strings', () => {
    expect(
      redactSensitive({ token: 'abc', nested: { password: '123', text: 'prefix abc suffix' } }, ['abc']),
    ).toEqual({ token: '[REDACTED]', nested: { password: '[REDACTED]', text: 'prefix [REDACTED] suffix' } })
  })
})

describe('SSRF and path confinement', () => {
  it.each([
    'http://127.0.0.1/',
    'http://localhost/',
    'http://169.254.169.254/latest',
    'http://[::1]/',
    'file:///etc/passwd',
  ])('blocks %s', async (url) => {
    await expect(assertSafeUrl(url)).rejects.toMatchObject({ code: 'SSRF_BLOCKED' })
  })

  it('blocks path traversal', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'dsh-core-'))
    await writeFile(path.join(base, 'ok.txt'), 'ok')
    await expect(resolveConfinedPath(base, 'ok.txt')).resolves.toContain('ok.txt')
    await expect(resolveConfinedPath(base, '../secret')).rejects.toMatchObject({ code: 'PATH_TRAVERSAL_BLOCKED' })
  })
})

describe('adapters and browser recorder', () => {
  it('marks AI/browser/code unavailable without explicit ports', async () => {
    const registry = createDefaultRegistry()
    for (const type of [
      'model',
      'agent',
      'skill',
      'browser',
      'code-javascript',
      'code-typescript',
      'code-python',
    ]) {
      expect(registry.get(type).definition.available).toBe(false)
      expect(() => registry.getExecutable(type)).toThrow(NodeUnavailableError)
      await expect(registry.get(type).execute({} as never)).rejects.toBeInstanceOf(NodeUnavailableError)
    }
  })

  it('generates Playwright scripts without raw sensitive values', () => {
    const script = generatePlaywrightScript({
      version: '1.0',
      name: 'login',
      startedAt: new Date().toISOString(),
      steps: [
        {
          id: '1',
          operation: 'fill',
          timestamp: new Date().toISOString(),
          locator: { kind: 'getByLabel', value: 'Password' },
          value: 'do-not-leak',
          sensitive: true,
        },
      ],
    })
    expect(script).toContain('[REDACTED]')
    expect(script).not.toContain('do-not-leak')
  })

  it('does not repeat the initial navigation in generated scripts', () => {
    const initialUrl = 'https://example.com/'
    const script = generatePlaywrightScript({
      version: '1.0',
      name: 'navigation',
      startedAt: new Date().toISOString(),
      initialUrl,
      steps: [
        { id: '1', operation: 'navigate', timestamp: new Date().toISOString(), url: initialUrl },
        { id: '2', operation: 'navigate', timestamp: new Date().toISOString(), url: 'https://example.com/next' },
      ],
    })
    expect(script.match(/page\.goto/g)).toHaveLength(2)
    expect(
      script.match(new RegExp(`page\\.goto\\("${initialUrl.replace(/[.*]/g, '\\$&')}"\\)`, 'g')),
    ).toHaveLength(1)
  })

  it('navigates an initial open once and redacts its URL in generated scripts', () => {
    const timestamp = new Date().toISOString()
    const script = generatePlaywrightScript({
      version: '1.0',
      name: 'open',
      startedAt: timestamp,
      steps: [
        { id: '1', operation: 'open', timestamp, url: 'https://user:hidden@example.test/?token=hidden&batch=4' },
        { id: '2', operation: 'click', timestamp, locator: { kind: 'getByText', value: 'Start' } },
      ],
    })
    expect(script).not.toContain('hidden')
    expect(script.match(/\.newPage\(\)/g)).toHaveLength(1)
    expect(script.match(/page\.goto/g)).toHaveLength(1)
    expect(script).toContain(
      'await page.goto("https://example.test/?token=%5BREDACTED%5D&batch=4")\nawait page.getByText("Start").click()',
    )
    expect(script).not.toContain('.close()')
  })

  it('opens later tabs in the same browser context and leaves an open without a URL blank', () => {
    const timestamp = new Date().toISOString()
    const script = generatePlaywrightScript({
      version: '1.0',
      name: 'tabs',
      startedAt: timestamp,
      initialUrl: 'https://example.test/login',
      steps: [
        { id: '1', operation: 'open', timestamp, url: 'https://example.test/orders' },
        { id: '2', operation: 'open', timestamp },
        { id: '3', operation: 'navigate', timestamp, url: 'https://example.test/receipt' },
      ],
    })
    expect(script.split('\n').filter((line) => /newContext|newPage|goto/.test(line))).toEqual([
      'const context = await browser.newContext()',
      'let page = await context.newPage()',
      'await page.goto("https://example.test/login")',
      'page = await context.newPage()',
      'await page.goto("https://example.test/orders")',
      'page = await context.newPage()',
      'await page.goto("https://example.test/receipt")',
    ])
  })

  it.each(['javascript:void(0)', 'file:///tmp/private', 'invalid'])('rejects an unsafe open URL %s', (url) => {
    const timestamp = new Date().toISOString()
    expect(() =>
      generatePlaywrightScript({
        version: '1.0',
        name: 'invalid',
        startedAt: timestamp,
        steps: [{ id: '1', operation: 'open', timestamp, url }],
      }),
    ).toThrow('Invalid recording URL')
  })
})
