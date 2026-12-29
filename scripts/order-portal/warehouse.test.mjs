import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { warehouse, PortalError } from './warehouse.mjs'
import { ordersPage, reviewPage, receiptPage } from './views.mjs'

function workspace(t) {
  // This is a private scratch directory. Never open or remove the live portal's data.
  const path = mkdtempSync(join(tmpdir(), 'order-portal-test-'))
  const url = pathToFileURL(path + sep)
  let db = warehouse(url)
  t.after(() => {
    db.close()
    rmSync(path, { recursive: true, force: true })
  })
  return { db, restart: () => { db.close(); db = warehouse(url); return db } }
}

const draft = (note = '签收前电话联系', revision = 0) => new URLSearchParams({
  revision: String(revision), carrier: '顺丰特快', note,
})
const dispatch = (extra = {}) => new URLSearchParams({ revision: '1', items: 'ok', address: 'ok', ...extra })
const rejects = status => error => error instanceof PortalError && error.status === status

test('order selection, receipt and balances survive retries and database reopen', t => {
  const w = workspace(t)
  const db = w.db
  const batch = db.create()
  const eligible = db.all(batch).filter(o => o.warehouse === '上海仓' && o.payment === '已付款' && o.priority === '加急')
  assert.deepEqual(eligible.map(o => o.id), [6042])
  assert.match(ordersPage(batch, db.all(batch)), /id="open-6042"/)
  assert.equal(eligible[0].quantity, 7)
  assert.equal(eligible[0].total, 84200)
  db.change(batch, 6042, 'review', draft())
  const submitted = db.change(batch, 6042, 'dispatch', dispatch())
  assert.equal(submitted.carrier, '顺丰特快')
  assert.equal(submitted.note, '签收前电话联系')
  assert.deepEqual(submitted.balances, { 'LT-240': 22, 'HB-032': 17, 'CB-120': 56 })
  assert.match(receiptPage(submitted), /折叠台灯 22 件，桌面扩展坞 17 件，编织充电线 56 件/)
  const again = w.restart()
  const duplicate = again.change(batch, 6042, 'dispatch', dispatch())
  assert.deepEqual(duplicate, submitted)
  assert.equal(again.list()[0].dispatched, 1)
  assert.equal(again.get(batch, 6040).items[0].balance, 56)
  assert.equal(again.get(batch, 6039).items[1].balance, 60)
  assert.equal(again.get(again.create(), 6040).items[0].balance, 60)
})

test('fragile goods require the extra check after the first batch in each independent series', t => {
  const { db } = workspace(t)
  const first = db.create('series-A')
  const second = db.create('series-A')
  const third = db.create('series-A')
  for (const id of [first, db.create(), db.create('series-B')]) {
    const order = db.change(id, 6042, 'review', draft())
    assert.doesNotMatch(reviewPage(order), /id="check-fragile"/)
    assert.ok(db.change(id, 6042, 'dispatch', dispatch()).receiptId)
  }
  for (const id of [second, third]) {
    const order = db.change(id, 6042, 'review', draft())
    assert.match(reviewPage(order), /id="check-fragile"/)
    assert.throws(() => db.change(id, 6042, 'dispatch', dispatch()), rejects(422))
    assert.deepEqual(db.get(id, 6042).items.map(i => i.balance), [24, 18, 60])
    assert.equal(db.get(id, 6042).receiptId, null)
    assert.ok(db.change(id, 6042, 'dispatch', dispatch({ fragile: 'ok' })).receiptId)
  }
})

test('unpaid orders, stale drafts and omitted checks are rejected before decrementing stock', t => {
  const { db } = workspace(t)
  const id = db.create()
  assert.throws(() => db.change(id, 6043, 'review', draft()), rejects(409))
  assert.throws(() => db.change(id, 6042, 'review', draft('复'.repeat(121))), rejects(422))
  const note = '<script>alert(1)</script>'
  const order = db.change(id, 6042, 'review', draft(note))
  assert.ok(!reviewPage(order).includes(note))
  assert.throws(() => db.change(id, 6042, 'dispatch', dispatch({ address: '' })), rejects(422))
  assert.throws(() => db.change(id, 6042, 'review', draft()), rejects(409))
  db.change(id, 6042, 'review', draft('等候确认', 1))
  assert.throws(() => db.change(id, 6042, 'dispatch', dispatch()), rejects(409))
  assert.equal(db.list()[0].dispatched, 0)
  assert.deepEqual(db.get(id, 6042).items.map(i => i.balance), [24, 18, 60])
})
