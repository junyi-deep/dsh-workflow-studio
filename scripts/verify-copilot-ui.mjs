// Exercise the real client slot and editor against a local DSH event fixture.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { verifyUi } from './ui-verification-server.mjs'
import { createSlotPage } from './slot-test-page.mjs'

let created = 0
const dsh = {
  listModels: () => [],
  listAgents: () => [],
  listSkills: () => [],
  workspaces: {
    available: () => true,
    has: () => true,
    list: async () => [],
    activate: async () => {},
    rename: async () => {},
    create: async () => 'native-' + ++created,
  },
}
await verifyUi(
  async ({ origin, service }) => {
    const browser = await chromium.launch({ channel: process.env.DSH_TEST_CDP_CHANNEL || undefined })
    try {
      const { page, errors } = await createSlotPage(browser, origin)
      page.setDefaultTimeout(18000)
      await page.setViewportSize({ width: 1460, height: 940 })
      const calls = []
      page.on('request', (r) => {
        if (/\/copilot\/(generate|modify|explain)/.test(r.url())) calls.push(r.url())
      })
      await page.addStyleTag({ content: 'body{margin:0}main{height:100vh}body>textarea{display:none}' })
      await page.evaluate(() => {
        const slots = new Map()
        window.client.apply({
          slots: {
            inject: (_, fn) => fn(),
            register: (options, component) => slots.set(options.name, { options, component }),
          },
          sessions: {
            create() {
              throw Error('unexpected session creation')
            },
            retain(id) {
              if (!window.retried) {
                window.retried = true
                throw new Error('Session not available yet')
              }
              window.retained = id
              let notify
              const entries = []
              const eventSource = {
                getSnapshot: () => ({ entries }),
                subscribe: (fn) => {
                  notify = fn
                  return () => {
                    notify = undefined
                  }
                },
              }
              window.reply = (actions, override = {}) => {
                const requestId = JSON.parse(
                  window.quote.split('\n').find((line) => line.startsWith('{"requestId"')),
                ).requestId
                const block = JSON.stringify({ requestId, actions, ...override })
                const text = '\x60\x60\x60workflow-studio\n' + block + '\n\x60\x60\x60'
                entries.push({
                  type: 'event',
                  event: {
                    seq: entries.length + 1,
                    type: 'assistant/message',
                    data: { message: { content: [{ type: 'text', text }] } },
                  },
                })
                notify()
              }
              return {
                binding: { eventSource, ctx: {} },
                ready: Promise.resolve(),
                release() {
                  window.releases = (window.releases ?? 0) + 1
                  if (notify) throw Error('proposal subscription still active at release')
                },
              }
            },
          },
          conversation: {
            input: {
              for: () => ({
                insertQuote: (text) => {
                  window.quote = text
                  return true
                },
              }),
            },
          },
        })
        const { component, options } = slots.get('main')
        window.mount.render(
          window.h(component, {
            usePanelInfo: () => true,
            ...options.inject(),
            SessionProvider: ({ children }) => children,
            renderSlot: () => window.h('div', {}, 'Native fixture'),
          }),
        )
      })
      const iframe = page.locator('iframe')
      await iframe.evaluate((el) => {
        el.src = '/designer/new?assistant=1'
      })
      const studio = page.frameLocator('iframe')
      const button = (name) => studio.getByRole('button', { name, exact: true })
      await button('AI 编排').click()
      await expect.poll(() => page.evaluate(() => window.quote)).toContain('workflow-studio')
      const definition = JSON.parse(
        await readFile(new URL('../examples/02-filter-map.json', import.meta.url), 'utf8'),
      )
      const actions = [{ tool: 'create_workflow', definition }]
      await page.evaluate((a) => window.reply(a, { requestId: 'stale' }), actions)
      await expect(button('应用到画布')).toHaveCount(0)
      await page.evaluate((a) => window.reply(a), actions)
      await button('取消提案').click()
      await button('AI 编排').click()
      await expect(button('AI 编排')).toBeEnabled()
      await page.evaluate((a) => window.reply(a), actions)
      await button('安全试跑').click()
      await button('应用到画布').click()
      await button('手动保存').click()
      await expect
        .poll(() => page.evaluate(() => document.querySelector('iframe').contentWindow.location.pathname))
        .toMatch(/designer\/[a-f0-9-]{36}/)
      await button('引用').click()
      await studio.getByLabel('搜索引用').fill(definition.nodes[1].id)
      await studio
        .getByLabel('工作流会话', { exact: true })
        .getByRole('button', { name: /当前画布 ·/ })
        .first()
        .click()
      await button('加入对话 · 1/8').click()
      await expect.poll(() => page.evaluate(() => window.quote)).toContain('neighbors')
      assert.equal(created, 1)
      assert.equal(await page.evaluate(() => window.retained), 'native-1')
      await page.evaluate(() => window.reply([{ tool: 'update_workflow', changes: { name: '新名称' } }]))
      await button('应用到画布').click()
      await expect(studio.getByLabel('工作流名称', { exact: true })).toHaveValue('新名称')
      await button('撤销').click()
      await expect(studio.getByLabel('工作流名称', { exact: true })).toHaveValue(definition.name)
      // A document navigation bypasses React cleanup in the outgoing frame.
      await expect(page.locator('.workflow-native-chat')).toHaveCount(1)
      const releases = await page.evaluate(() => window.releases ?? 0)
      await iframe.evaluate((el) => {
        el.src = '/executions'
      })
      await expect(page.locator('.workflow-native-chat')).toHaveCount(0)
      await expect.poll(() => page.evaluate(() => window.releases)).toBe(releases + 1)
      assert.deepEqual(calls, [])
      assert.deepEqual(errors, [])
      console.log(
        'Native DSH conversation, draft adoption, references, proposal events, trial, apply and undo passed.',
      )
    } finally {
      await browser.close()
    }
  },
  { dsh },
)
