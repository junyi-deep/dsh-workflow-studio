// Use Playwright's own channel lookup (including Windows per-user installs).
// Each launch still gets a new temporary profile. Never attach to personal tabs.
export async function launchChromium(chromium, options) {
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (options.channel || options.executablePath || !/Executable doesn't exist/i.test(error.message)) throw error
  }
  const channels = process.platform === 'win32' ? ['msedge', 'chrome'] : ['chrome', 'msedge']
  for (const channel of channels) {
    try {
      return await chromium.launch({ ...options, channel })
    } catch (error) {
      if (!/not found|doesn't exist/i.test(error.message)) throw error
    }
  }
  throw Object.assign(new Error('请安装 Edge、Chrome 或 Playwright Chromium 后重试。'), {
    code: 'BROWSER_NOT_INSTALLED',
  })
}
