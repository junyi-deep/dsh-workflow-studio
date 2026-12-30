import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'

// Use full Chromium. The headless shell on Linux may not write
// DevToolsActivePort. A new temporary profile and port 0 guarantee that these
// tests only connect to the browser they started.
export async function launchCdpFixture(profile) {
  const context = await chromium.launchPersistentContext(profile, {
    channel: process.env.DSH_TEST_CDP_CHANNEL || 'chromium',
    headless: true,
    args: ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'],
  })
  try {
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      const contents = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error
        return ''
      })
      const [port, path] = contents.trim().split(/\r?\n/)
      if (/^\d+$/.test(port) && /^\/devtools\/browser\/[\w-]+$/.test(path)) return { context, port, path }
      await delay(50)
    }
    throw new Error('The temporary Chromium profile did not publish its CDP endpoint')
  } catch (error) {
    await context.close()
    throw error
  }
}
