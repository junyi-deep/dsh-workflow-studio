import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'

export async function createSlotPage(browser, origin = 'http://studio.test') {
  const page = await browser.newPage()
  const errors = []
  page.setDefaultTimeout(4000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route(origin === 'http://studio.test' ? origin + '/**' : origin + '/fixture-shell', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<main></main><textarea></textarea>' }),
  )
  await page.goto(origin + (origin === 'http://studio.test' ? '/' : '/fixture-shell'))
  const { outputFiles } = await build({
    stdin: {
      contents: `import * as React from 'react'
        import * as ReactDOM from 'react-dom'
        import { createRoot } from 'react-dom/client'
        window.__ModuleLoader__ = { load(d) { window.client = d.factory(m => m === 'react' ? React : ReactDOM) } }
        window.mount = createRoot(document.querySelector('main'))
        window.h = React.createElement`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
  })
  await page.addScriptTag({ content: outputFiles[0].text })
  await page.addScriptTag({ content: await readFile(new URL('../dsh/client.js', import.meta.url), 'utf8') })
  return { page, errors }
}
