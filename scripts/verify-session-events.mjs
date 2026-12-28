// Exercise the actual plugin loader and iframe boundary with local DSH session feeds.
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { createSlotPage } from './slot-test-page.mjs'

const browser = await chromium.launch({ headless: true })
try {
  const { page, errors } = await createSlotPage(browser)
  await page.evaluate(() => {
    function feed() {
      const entries = []
      const listeners = new Set()
      let change
      return {
        listeners,
        getSnapshot: () => ({ entries, change }),
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        append(type, data) {
          const event = { type, data, seq: entries.length + 1 }
          const entry = { type: type === 'assistant/live-chunk' ? 'transient' : 'event', event }
          entries.push(entry)
          change = { kind: 'append', entries: [entry] }
          listeners.forEach((fn) => fn())
        },
      }
    }
    window.feeds = { a: feed(), b: feed() }
    const input = {
      state: { getSnapshot: () => ({ phase: 'plain', attachmentIds: [], occurrences: [] }) },
      canInsertReferences: () => true,
      focus() {},
    }
    const resolver = {
      for: () => input,
      requestDraftInitialization(_, { prompt }) {
        window.draft = prompt
        return 'applied'
      },
    }
    let View
    window.client.apply({
      sessions: {
        scope: () => ({ get: () => ({ input: resolver }) }),
        binding: (session) => ({ eventSource: window.feeds[session] }),
      },
      inject(_names, callback) {
        callback(this)
      },
      slots: {
        inject: (_, callback) => callback(),
        register({ name }, component) {
          if (name === 'conversation.view') View = component
        },
      },
    })
    window.show = ([sessionId, denied]) =>
      window.mount.render(window.h(View, { sessionId, useAccess: (key) => key !== denied }))
    // Queue a same-source acknowledgement behind all earlier messages, including empty responses.
    addEventListener('message', ({ source, data }) => {
      if (data === 'flush') source.postMessage('flush', location.origin)
    })
  })

  const frame = page.frameLocator('iframe').locator('body')
  async function show(session, denied) {
    await page.evaluate(() => window.mount.render(null))
    await page.locator('iframe').waitFor({ state: 'detached' })
    await page.evaluate(([session, denied]) => window.show([session, denied]), [session, denied])
    return frame.evaluate(() => {
      window.inbox = []
      addEventListener('message', ({ data }) => {
        if (data === 'flush') window.done(window.inbox.splice(0))
        else window.inbox.push(data)
      })
      const resume = location.search.includes('dshResume=1')
      if (!resume) history.replaceState(null, '', '/workflow-studio/copilot?dshSession=1&workflowId=test')
      return resume
    })
  }
  const prefix = 'dsh-workflow-studio:'
  const id = 'a1234567-0000-0000-0000-000000000001'
  const base = 'b'.repeat(64)
  const send = (action, key = 'watcher') =>
    frame.evaluate(
      (_, command) =>
        new Promise((resolve) => {
          window.done = resolve
          if (command) parent.postMessage(command, location.origin)
          parent.postMessage('flush', location.origin)
        }),
      action && { type: prefix + action, id: key, ...(action === 'draft' && { base, text: '创建工作流' }) },
    )
  const emit = (session, ...events) =>
    page.evaluate(
      ([session, events]) => {
        for (const event of events) window.feeds[session].append(...event)
      },
      [session, events],
    )
  const subscriptions = () => page.evaluate(() => window.feeds.a.listeners.size)
  const packet = (phase) => ({ type: prefix + 'proposal', watcher: 'watcher', id, base, phase })
  const start = async () => {
    assert.deepEqual(await send('draft', id), [{ type: prefix + 'draft-result', id, ok: true }])
    assert.deepEqual(await send('watch'), [packet('waiting')])
    assert.equal(await subscriptions(), 1)
  }
  await show('a')
  await start()
  const prompt = await page.evaluate(() => window.draft)
  assert.ok(prompt.includes('[DSH Workflow Studio #' + id + ']'))
  const text = (text) => ({ type: 'text', text })
  const begin = (turn, kind = 'user', message = prompt) => [
    ['turn/start', { turn }],
    ['user/message', { source: { kind }, content: [text(message)] }],
  ]
  const answer = (turn, content, interrupted = false) => [
    'assistant/message',
    { turn, interrupted, message: { content } },
  ]
  const end = (turn, kind = 'completed') => ['turn/end', { turn, reason: { kind } }]
  const secret = [text('not a proposal'), { type: 'tool-call', input: 'private' }]
  const final = [text('{"actions":'), { type: 'reasoning', text: 'private' }, text('[]}')]
  const reply = { ...packet('reply'), text: '{"actions":[]}' }
  await emit('b', ...begin(1), answer(1, final), end(1))
  await emit('a', ...begin(1, 'user', 'other task'), answer(1, final), end(1))
  await emit('a', ...begin(2, 'agent'), answer(2, final), end(2))
  assert.deepEqual(await send(), [])
  await emit('a', ...begin(3), ['assistant/live-chunk', { turn: 3, chunk: text('partial') }], answer(3, secret))
  assert.deepEqual(await send(), [packet('generating')])
  await emit('a', answer(3, final), answer(2, secret), end(2))
  assert.deepEqual(await send(), [])
  assert.equal((await send('latest'))[0].phase, 'error')
  await emit('a', end(3), end(3))
  assert.deepEqual(await send(), [reply])
  assert.equal(await subscriptions(), 0)
  await send('finish', id)

  // Reuse the marker to check that older messages at or before the cursor are ignored.
  await start()
  await emit('a', ...begin(4))
  assert.equal(await show('b'), false)
  assert.equal(await subscriptions(), 0)
  await emit('a', answer(4, final), end(4))
  assert.deepEqual(await send('watch'), [])
  for (const denied of ['session/events', 'session/observeEvent']) {
    await show('a', denied)
    for (const action of ['watch', 'latest']) {
      const [response] = await send(action)
      assert.equal(response.phase, 'error')
      assert.equal(response.text, undefined)
    }
    assert.equal((await send('draft', id))[0].ok, false)
  }
  assert.equal(await show('a'), true)
  assert.deepEqual(await send('watch'), [reply])
  await send('finish', id)
  assert.equal(await show('a'), false)
  assert.deepEqual(await send('watch'), [])
  assert.deepEqual(await send('latest'), [
    { type: prefix + 'proposal', watcher: 'watcher', phase: 'reply', text: reply.text },
  ])

  for (const [turn, content, interrupted, reason] of [
    [5, final, false, 'aborted'],
    [6, final, true, 'completed'],
    [7, secret, false, 'completed'],
  ]) {
    await start()
    await emit('a', ...begin(turn), answer(turn, content, interrupted), end(turn, reason))
    const [generating, failure, ...extra] = await send()
    assert.deepEqual(generating, packet('generating'))
    assert.equal(failure.phase, 'error')
    assert.equal(failure.text, undefined)
    assert.deepEqual(extra, [])
    assert.equal(await subscriptions(), 0)
    await send('finish', id)
  }
  await start()
  await send('finish', id)
  assert.equal(await subscriptions(), 0)
  assert.deepEqual(await send('watch'), [])
  assert.deepEqual(errors, [])
  console.log('Session event isolation, final reply, replay, permissions and cancellation passed.')
} finally {
  await browser.close()
}
