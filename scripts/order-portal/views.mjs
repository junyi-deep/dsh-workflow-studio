import { carriers, serial } from './warehouse.mjs'
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const money = cents => '¥' + (cents / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2 })
const base = o => '/batch/' + o.batch + '/order/' + o.id
const time = value => new Date(value).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })
const logo = `<svg viewBox="0 0 34 34" aria-hidden="true"><rect fill="#ff7a39" width="34" height="34" rx="8"/><path fill="#162541" d="m5 12 12-6 12 6-12 6zm1 3 10 5v9L6 24zm12 5 10-5v9l-10 5z"/></svg>`
export function shell(batch, title, content) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · 经纬仓配</title>
  <link rel="stylesheet" href="/style.css"><script defer src="/client.js"></script></head>
  <body><header><div class="wide mast">
    <div class="brand">${logo} 经纬仓配</div><nav>
    ${batch ? `<a id="orders-nav" href="/batch/${batch}" aria-current="page">出库管理</a>` : ''}
    <a id="history-nav" href="/history" ${batch ? '' : 'aria-current="page"'}>批次记录</a></nav>
    <span class="local">本地业务练习</span>
  </div></header><main class="wide">
  <div class="path">仓储中心 <i>/</i> ${batch ? `批次 B${serial(batch)} <i>/</i>` : ''} ${esc(title)}</div>
  ${content}</main>
  <footer class="wide">经纬仓配　·　本地独立库存，不向承运商发送数据</footer></body></html>`
}

function badge(value) {
  const tone = { '已付款': 'blue', '加急': 'heat', '已出库': 'blue', '待付款': 'mute', '草稿': 'warm' }[value] ?? ''
  return `<span class="badge ${tone}">${value}</span>`
}
const state = o => o.receiptId ? '已出库' : o.payment !== '已付款' ? '待收款' : o.carrier ? '草稿' : '待出库'
const filter = (title, field, options) => `<div class="filter" role="group" aria-label="${title}">
  <span>${title}</span>${[['all', '全部'], ...options].map(([key, label]) =>
    `<button id="${field}-${key}" data-field="${field}" data-value="${key === 'all' ? '' : label}" aria-label="${title} · ${label}" aria-pressed="${key === 'all'}">${label}</button>`).join('')}
</div>`
export function ordersPage(batch, orders) {
  const remaining = orders.filter(o => !o.receiptId && o.payment === '已付款')
  const counts = [
    ['订单总数', orders.length], ['待出库', remaining.length],
    ['加急待发', remaining.filter(o => o.priority === '加急').length], ['已出库', orders.filter(o => o.receiptId).length],
  ]
  return shell(batch, '出库管理', `<div class="title"><h1>出库管理</h1><a class="btn" id="new-batch" href="/">新建练习批次</a></div>
    <div class="stats">${counts.map(([title, num]) => `<div>${title}<b>${num}</b></div>`).join('')}</div>
    <section><div class="filters">
    ${filter('发货仓', 'warehouse', [['sh', '上海仓'], ['hz', '杭州仓']])}
    ${filter('付款状态', 'payment', [['paid', '已付款'], ['pending', '待付款']])}
    ${filter('优先级', 'priority', [['urgent', '加急'], ['standard', '普通']])}
    </div>
    <div class="bar"><h2>订单明细</h2><output id="matched">共 ${orders.length} 笔</output></div>
    <div class="scroll"><table class="orders"><thead><tr><th>订单编号</th><th>客户</th><th>发货仓</th><th>付款状态</th><th>优先级</th><th>件数</th><th class="right">货品金额</th><th>出库状态</th><th class="right">操作</th></tr></thead>
    <tbody>${orders.map(o => {
      const action = o.receiptId ? '查看回执' : o.payment === '已付款' ? '处理订单' : '查看详情'
      return `<tr id="row-${o.id}" data-warehouse="${o.warehouse}" data-payment="${o.payment}" data-priority="${o.priority}">
        <td class="code">${o.orderNo}</td><td>${o.customer}</td><td>${o.warehouse}</td><td>${badge(o.payment)}</td>
        <td>${badge(o.priority)}</td><td>${o.quantity}</td><td class="right">${money(o.total)}</td><td>${badge(state(o))}</td>
        <td class="right"><a id="open-${o.id}" aria-label="${action} ${o.orderNo} · ${o.warehouse} · ${o.payment} · ${o.priority} · ${state(o)}" href="${base(o)}${o.receiptId ? '/receipt' : ''}">${action}</a></td>
      </tr>`
    }).join('')}</tbody></table></div>
    <p id="no-orders" hidden>没有符合条件的订单</p></section>`)
}

function goods(o) {
  return `<section class="goods"><div class="bar"><h2>商品清单</h2>${o.items.length} 种 · ${o.quantity} 件</div>
    <div class="scroll"><table><thead><tr><th>商品 / 规格</th><th>SKU</th><th class="right">数量</th><th class="right">${o.receiptId ? '出库后库存' : '可用库存'}</th><th class="right">小计</th></tr></thead>
    <tbody>${o.items.map(item => `<tr><td><strong>${item.name}</strong><small>${item.variant}</small></td><td class="code">${item.sku}</td><td class="right">${item.count}</td><td class="right">${item.balance}</td><td class="right">${money(item.count * item.unit)}</td></tr>`).join('')}</tbody></table></div>
    <div class="sum">货品合计 <strong>${money(o.total)}</strong></div></section>`
}
function destination(o) {
  return `<section class="pad"><h2>收货信息</h2><div class="info" id="destination" data-testid="destination">
  <b>${o.customer}</b><p>${o.address}</p></div></section>`
}
function heading(o, title) {
  return `<div class="title"><h1>${title}</h1>${badge(o.priority)}<a class="back" id="back-orders" href="/batch/${o.batch}">返回订单列表</a></div>
  <div class="summary" id="order-summary" data-testid="order-summary">${o.orderNo}　·　${o.warehouse}　·　${o.payment}　·　${o.customer}</div>`
}
function form(o, step) {
  return `<form id="${step}-form" method="post" action="${base(o)}/${step}"><input type="hidden" name="revision" value="${o.revision}">`
}
export function detailsPage(o) {
  const carrier = `<fieldset><legend>发运方式</legend>${carriers.map(([id, name, eta, cents]) =>
      `<button type="button" id="carrier-${id}" data-carrier="${name}" aria-label="${name}" aria-pressed="${o.carrier === name}">
        <b>${name}</b><span>${eta}</span><span>${money(cents)}</span></button>`).join('')}</fieldset>`
  return shell(o.batch, '订单详情', `${heading(o,'订单详情')}
    <div class="columns"><div>${goods(o)}${destination(o)}</div>
    <section class="pad">${o.payment === '已付款' ? `${form(o,'review')}
      ${carrier}<input type="hidden" id="chosen-carrier" name="carrier" value="${o.carrier ?? ''}">
      <label class="field" for="shipping-note">发运备注</label>
      <textarea id="shipping-note" name="note" rows="3" maxlength="120" placeholder="选填，最多 120 字">${esc(o.note)}</textarea>
      <p id="need-carrier" role="alert" hidden>请选择发运方式</p>
      <button id="review-order" class="primary" type="submit">进入出库复核</button>
    </form>` : '<h2>待付款</h2><p>尚未收款，无法出库。</p>'}</section></div>`)
}
function shipping(o) {
  return `<dl><dt>发运方式</dt><dd>${esc(o.carrier)}</dd><dt>运费</dt><dd>${money(o.shipping)}</dd>
    <dt>发运备注</dt><dd>${esc(o.note || '无')}</dd></dl>`
}
export function reviewPage(o) {
  return shell(o.batch,'出库复核', `${heading(o, '出库复核')}
  <div class="columns"><div>${goods(o)}${destination(o)}</div>
  <section class="pad"><div class="bar inline"><h2>发运信息</h2><a id="edit-order" href="${base(o)}">修改</a></div>
  <div id="shipping-summary" data-testid="shipping-summary">${shipping(o)}</div>
  ${form(o,'dispatch')}<div class="checks">
    <label><input type="checkbox" name="items" value="ok" id="check-items" required>商品、规格与数量已核对</label>
    <label><input type="checkbox" name="address" value="ok" id="check-address" required>收货地址已核对</label>
    ${o.fragile ? '<label><input type="checkbox" name="fragile" value="ok" id="check-fragile" required>易碎品防护包装已核对</label>' : ''}
  </div>
  <p id="review-warning" data-testid="review-warning" role="alert" hidden></p>
  <button id="submit-dispatch" class="primary" type="submit">提交出库</button>
  </form></section></div>`)
}
export function receiptPage(o) {
  const inventory = o.items.map(i => i.name + ' ' + i.balance + ' 件').join('，')
  return shell(o.batch, '出库回执', `<div class="title"><h1>出库回执</h1><a class="back" id="back-orders" href="/batch/${o.batch}">返回订单列表</a></div>
    <section class="receipt"><div id="receipt-summary" data-testid="receipt-summary">
    <h2>出库成功</h2>
    <p>回执编号 <strong class="code" id="receipt-id" data-testid="receipt-id">${o.receiptId}</strong></p>
    <p>订单编号 ${o.orderNo}　·　${o.warehouse}　·　共 ${o.quantity} 件</p>
    <p>发运方式 ${o.carrier}　·　发运备注 ${esc(o.note || '无')}</p>
    <p>剩余库存 <strong id="remaining-stock" data-testid="remaining-stock">${inventory}</strong></p>
    </div><div class="ticket"><div class="barcode" aria-hidden="true"></div><span>${time(o.dispatched)}</span>
    <a class="btn" id="export-receipt" download href="${base(o)}/receipt.json">导出回执 JSON</a></div></section>
    ${goods(o)}${destination(o)}`)
}

export function historyPage(records) {
  return shell(null, '批次记录', `<div class="title"><h1>批次记录</h1><a class="btn" id="new-batch" href="/">新建练习批次</a></div>
    <section><div class="bar"><h2>最近批次</h2>最多显示 100 个</div>
    <div class="scroll"><table><thead><tr><th>批次</th><th>创建时间</th><th>已出库</th><th>回执</th></tr></thead>
    <tbody>${records.map(row => `<tr><td><a class="code" id="batch-${row.id}" href="${row.url}">B${serial(row.id)}</a></td>
    <td>${time(row.created)}</td><td>${row.dispatched} 笔</td>
    <td>${row.receipts.map(r => `<a id="receipt-${r.receiptId}" class="code" href="${r.url}">${r.receiptId}</a>`).join('　') || '—'}</td></tr>`).join('')}</tbody></table></div>
    ${records.length ? '' : '<p>暂无练习记录</p>'}</section>`)
}
