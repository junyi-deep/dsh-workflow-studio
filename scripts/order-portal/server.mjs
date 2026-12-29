import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { warehouse, PortalError } from './warehouse.mjs'
import { ordersPage, detailsPage, reviewPage, receiptPage, historyPage, shell } from './views.mjs'

const host = '127.0.0.1'
const port = 31879
export const origin = `http://${host}:${port}`

export function app(directory) {
  const db = warehouse(directory)
  const server = createServer(async (req, res) => {
    res.setHeader('X-Workflow-Studio-Sandbox', 'disposable')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'")
    function send(data, type = 'text/html', code = 200) {
      res.writeHead(code, { 'Content-Type': type + '; charset=utf-8' })
      res.end(data)
    }
    const redirect = path => {
      res.writeHead(303, { Location: path })
      res.end()
    }
    const json = obj => send(JSON.stringify(obj, null, 2), 'application/json')
    let batch
    try {
      if (req.headers.host !== host + ':' + port || (req.headers.origin && req.headers.origin !== origin))
        throw new PortalError(403, '仅限本机访问')
      if (req.method === 'POST' && (req.headers.origin !== origin || req.headers['sec-fetch-site'] === 'cross-site'))
        throw new PortalError(403, '来源不受信任')
      const url = new URL(req.url, origin)
      const path = url.pathname
      if (req.method === 'HEAD' && (path === '/' || path === '/practice')) return send('', 'text/html', 204)
      if (req.method === 'GET') {
        if (path === '/style.css' || path === '/client.js')
          return send(readFileSync(new URL('.' + path, import.meta.url)), path === '/style.css' ? 'text/css' : 'text/javascript')
        if (path === '/favicon.ico') return send('', 'image/x-icon', 204)
        if (path === '/' || path === '/practice') {
          const series = path === '/' ? null : (url.searchParams.get('series') || 'default').slice(0, 64)
          return redirect('/batch/' + db.create(series))
        }
        if (path === '/api/batches') return json(db.list())
        if (path === '/history') return send(historyPage(db.list()))
        const rows = path.match(/^\/(api\/)?batch\/(\d+)$/)
        if (rows) {
          batch = Number(rows[2])
          const list = db.all(batch)
          return rows[1] ? json(list) : send(ordersPage(batch, list))
        }
      }
      const match = path.match(/^\/batch\/(\d+)\/order\/(\d+)(?:\/(review|dispatch|receipt|receipt\.json))?$/)
      if (!match) throw new PortalError(404, '页面不存在')
      batch = Number(match[1])
      const id = Number(match[2]), action = match[3], base = `/batch/${batch}/order/${id}`
      if (req.method === 'POST' && ['review', 'dispatch'].includes(action)) {
        if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded')
          throw new PortalError(415, '请使用网页表单')
        let payload = ''
        req.setEncoding('utf8')
        for await (const chunk of req) {
          payload += chunk
          if (payload.length > 8192) throw new PortalError(413, '内容过长')
        }
        const order = db.change(batch, id, action, new URLSearchParams(payload))
        return redirect(base + (order.receiptId ? '/receipt' : '/review'))
      }
      if (req.method !== 'GET') throw new PortalError(405, '操作不支持')
      const order = db.get(batch, id)
      if (action === 'receipt.json' && order.receiptId) {
        res.setHeader('Content-Disposition', 'attachment; filename="' + order.receiptId + '.json"')
        return json(order)
      }
      if (order.receiptId) return action === 'receipt' ? send(receiptPage(order)) : redirect(base + '/receipt')
      if (action === 'review') return order.carrier ? send(reviewPage(order)) : redirect(base)
      if (!action) return send(detailsPage(order))
      throw new PortalError(404, '回执尚未生成')
    } catch (err) {
      const known = err instanceof PortalError
      if (!known) console.error(err)
      const message = known ? err.message : '本地服务异常'
      send(shell(batch, '请求未完成', `<h1>${message}</h1><a class="btn" id="back" href="${batch ? '/batch/' + batch : '/history'}">返回</a>`), 'text/html', known ? err.status : 500)
    }
  })
  server.on('close', db.close)
  return server
}
if (fileURLToPath(import.meta.url) === process.argv[1]) {
  app().listen(port, host, () => console.log('经纬仓配 ' + origin + '/'))
}
