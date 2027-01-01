import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { startStandalone } from '../packages/server/dist/standalone.js'
import { createPlaywrightBrowserServices } from '../dsh/browser.js'

// Verification must never mutate an already running Studio by default.
export async function verifyUi(test, { origin, browser = false, authToken, dsh, managedSkills, database = ':memory:' } = {}) {
  if (origin) return test({ origin })
  const temp = await mkdtemp(join(tmpdir(), 'dsh-workbench-'))
  const browserDataDirectory = join(temp, 'browser')
  let sidecar, service, vite
  try {
    if (browser) sidecar = createPlaywrightBrowserServices({
      dataDirectory: browserDataDirectory, headless: true, recorderHeadless: true,
    })
    service = await startStandalone({
      authToken, dsh, managedSkills, port: 0, database, masterKey: crypto.randomUUID(), browserDataDirectory,
      adapters: { browser: sidecar?.adapter }, browser: sidecar?.services,
    })
    const target = 'http://127.0.0.1:' + service.app.server.address().port
    vite = await createServer({
      configFile: fileURLToPath(new URL('../app/vite.config.ts', import.meta.url)),
      // The UI suite starts a separate Vite process per scenario. Share only
      // its dependency cache, separate from the dev server and test profiles.
      cacheDir: fileURLToPath(new URL('../node_modules/.vite/studio-ui-tests', import.meta.url)),
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null, proxy: { '/api': { target, ws: true, changeOrigin: true } } },
    })
    await vite.listen()
    return await test({ origin: 'http://127.0.0.1:' + vite.httpServer.address().port, service, target })
  } finally {
    await vite?.close()
    await service?.app.close()
    await sidecar?.close()
    await rm(temp, { recursive: true, force: true })
  }
}
