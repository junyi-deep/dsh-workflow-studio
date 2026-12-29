import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

// Each batch is independent. All orders from the same warehouse compete for
// the batch's stock. Receipt lines retain the balance at the time of dispatch.
const products = {
  'LT-240': ['折叠台灯', '雾白 · 12 W', 18900, 24],
  'HB-032': ['桌面扩展坞', '深灰 · 8 合 1', 26800, 18],
  'CB-120': ['编织充电线', '岩灰 · 1.2 m', 4900, 60],
  'KB-087': ['无线键盘', '雾白 · 87 键', 36900, 12],
  'MS-271': ['静音鼠标', '深灰 · 双模', 12900, 36],
}
const fixtures = [
  [6045, '上海仓', '已付款', '普通', '湖岸设计', '上海市徐汇区漕溪路 38 号', { 'KB-087': 1, 'MS-271': 1 }],
  [6044, '杭州仓', '已付款', '加急', '小满文化', '浙江省杭州市拱墅区运河路 22 号', { 'HB-032': 1 }],
  [6043, '上海仓', '待付款', '加急', '青禾工坊', '江苏省苏州市姑苏区平江路 36 号', { 'LT-240': 3 }],
  [6042, '上海仓', '已付款', '加急', '山海工作室', '上海市浦东新区银城中路 188 号 6 楼', { 'LT-240': 2, 'HB-032': 1, 'CB-120': 4 }],
  [6041, '杭州仓', '已付款', '普通', '望野商行', '浙江省宁波市鄞州区新城路 26 号', { 'MS-271': 5, 'KB-087': 2 }],
  [6040, '上海仓', '已付款', '普通', '南风科技', '上海市杨浦区政通路 128 号', { 'CB-120': 6 }],
  [6039, '杭州仓', '待付款', '普通', '理想空间', '浙江省杭州市西湖区龙井路 60 号', { 'LT-240': 2, 'CB-120': 2 }],
]
export const carriers = [
  ['sf-standard', '顺丰标快', '预计 2 天', 1800],
  ['sf-express', '顺丰特快', '预计次日', 2600],
  ['jd', '京东快递', '预计 2 天', 1600],
]
export const serial = id => String(id).padStart(5, '0')
export const recordNo = id => 'SO-' + id
export class PortalError extends Error {
  constructor(status, msg) {
    super(msg)
    this.status = status
  }
}
export function warehouse(directory = new URL('./.local/', import.meta.url)) {
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const db = new DatabaseSync(fileURLToPath(new URL('warehouse.sqlite', directory)))
  db.exec(`
    PRAGMA busy_timeout = 3500;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created TEXT NOT NULL,
      series TEXT, fragile INTEGER NOT NULL CHECK(fragile IN (0,1))
    );
    CREATE TABLE IF NOT EXISTS stock (
      batch INTEGER NOT NULL REFERENCES batches(id), warehouse TEXT NOT NULL,
      sku TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity >= 0),
      PRIMARY KEY(batch,warehouse,sku)
    );
    CREATE TABLE IF NOT EXISTS orders (
      batch INTEGER NOT NULL REFERENCES batches(id), id INTEGER NOT NULL,
      warehouse TEXT NOT NULL, payment TEXT NOT NULL, priority TEXT NOT NULL,
      customer TEXT NOT NULL, address TEXT NOT NULL, items TEXT NOT NULL,
      carrier TEXT, note TEXT, revision INTEGER NOT NULL DEFAULT 0,
      receiptId TEXT UNIQUE, dispatched TEXT, balances TEXT,
      PRIMARY KEY(batch,id)
    );
  `)
  const txn = fn => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function create(series = null) {
    return txn(() => {
      const fragile = series && db.prepare('SELECT 1 FROM batches WHERE series=? LIMIT 1').get(series) ? 1 : 0
      const id = db.prepare('INSERT INTO batches(created,series,fragile) VALUES(?,?,?)').run(new Date().toISOString(), series, fragile).lastInsertRowid
      const stock = db.prepare('INSERT INTO stock VALUES(?,?,?,?)')
      for (const location of new Set(fixtures.map(item => item[1]))) {
        for (const [sku, [, , , qty]] of Object.entries(products)) stock.run(id, location, sku, qty)
      }
      const order = db.prepare('INSERT INTO orders(batch,id,warehouse,payment,priority,customer,address,items) VALUES(?,?,?,?,?,?,?,?)')
      for (const [key, location, paid, priority, client, addr, lines] of fixtures)
        order.run(id, key, location, paid, priority, client, addr, JSON.stringify(lines))
      return id
    })
  }
  function enrich(data) {
    if (!data) throw new PortalError(404, '订单不存在')
    const snapshot = JSON.parse(data.balances)
    const lines = Object.entries(JSON.parse(data.items)).map(([sku, count]) => {
      const [name, variant, unit] = products[sku]
      const balance = snapshot?.[sku] ?? db.prepare('SELECT quantity FROM stock WHERE batch=? AND warehouse=? AND sku=?')
        .get(data.batch, data.warehouse, sku).quantity
      return { sku, name, variant, unit, count, balance }
    })
    const total = lines.reduce((acc, row) => acc + row.unit * row.count, 0)
    const quantity = lines.reduce((acc, row) => acc + row.count, 0)
    const shipping = carriers.find(([, name]) => name === data.carrier)?.[3] ?? 0
    const fragile = !!db.prepare('SELECT fragile FROM batches WHERE id=?').get(data.batch).fragile && lines.some(i => i.sku === 'LT-240')
    return { ...data, items: lines, balances: snapshot, total, quantity, shipping, fragile, orderNo: recordNo(data.id) }
  }
  function all(batch) {
    const orders = db.prepare('SELECT * FROM orders WHERE batch=? ORDER BY id DESC').all(batch)
    if (!orders.length) throw new PortalError(404, '找不到批次')
    return orders.map(enrich)
  }
  function get(batch, id) {
    return enrich(db.prepare('SELECT * FROM orders WHERE batch=? AND id=?').get(batch, id))
  }
  function change(batch, id, action, form) {
    return txn(() => {
      const order = get(batch, id)
      if (order.receiptId) return order
      if (order.payment !== '已付款') throw new PortalError(409, '待付款订单无法出库')
      if (form.get('revision') !== String(order.revision)) throw new PortalError(409, '订单信息已变更，请重新核对')
      if (action === 'review') {
        const carrier = form.get('carrier')
        const note = (form.get('note') ?? '').trim()
        if (!carriers.some(([, name]) => name === carrier)) throw new PortalError(422, '缺少有效的发运方式')
        if (note.length > 120) throw new PortalError(422, '发运备注不得超过 120 字')
        db.prepare('UPDATE orders SET carrier=?,note=?,revision=revision+1 WHERE batch=? AND id=?')
          .run(carrier, note, batch, id)
      } else if (action === 'dispatch') {
        if (!order.carrier || form.get('items') !== 'ok' || form.get('address') !== 'ok')
          throw new PortalError(422, '请先核对商品与地址')
        if (order.fragile && form.get('fragile') !== 'ok')
          throw new PortalError(422, '本单含易碎品，请核对防护包装')
        const balances = {}
        for (const { sku, count } of order.items) {
          const after = db.prepare('UPDATE stock SET quantity=quantity-? WHERE batch=? AND warehouse=? AND sku=? AND quantity>=? RETURNING quantity')
            .get(count, batch, order.warehouse, sku, count)
          if (!after) throw new PortalError(409, '库存不足，未扣减库存')
          balances[sku] = after.quantity
        }
        db.prepare('UPDATE orders SET receiptId=?,dispatched=?,balances=?,revision=revision+1 WHERE batch=? AND id=?')
          .run('OUT-' + serial(batch) + '-' + id, new Date().toISOString(), JSON.stringify(balances), batch, id)
      } else throw new PortalError(404, '操作不存在')
      return get(batch, id)
    })
  }
  const list = () => db.prepare(`
    SELECT b.id,b.created,b.series,b.fragile,COUNT(o.receiptId) AS dispatched
    FROM batches b JOIN orders o ON b.id=o.batch
    GROUP BY b.id ORDER BY b.id DESC LIMIT 100
  `).all().map(({ id, created, series, fragile, dispatched }) => ({
    id, created, series, fragile: !!fragile, dispatched, url: '/batch/' + id,
    receipts: db.prepare('SELECT id,receiptId,warehouse,carrier,note,balances,dispatched FROM orders WHERE batch=? AND receiptId IS NOT NULL ORDER BY dispatched DESC')
      .all(id).map(row => ({ ...row, balances: JSON.parse(row.balances), url: '/batch/' + id + '/order/' + row.id + '/receipt' })),
  }))
  return { create, list, all, get, change, close: () => db.close() }
}
