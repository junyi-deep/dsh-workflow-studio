// Both functions run in the page. Keep them closed over their arguments so
// the desktop guest, Playwright and the downloaded script use the same checks.
export function recordedField({ label, placeholder }: { label: string; placeholder: string }) {
  const clean = (s?: string | null) => s?.trim().replace(/\s+/g, ' ') ?? ''
  const primary: (HTMLInputElement | HTMLTextAreaElement)[] = []
  const fallback: (HTMLInputElement | HTMLTextAreaElement)[] = []
  for (const el of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea')) {
    if (
      !el.getClientRects().length ||
      getComputedStyle(el).visibility !== 'visible' ||
      el.closest('[hidden],[inert],[aria-hidden=true]')
    )
      continue
    const aria =
      clean(
        el
          .getAttribute('aria-labelledby')
          ?.split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent)
          .join(' '),
      ) || clean(el.getAttribute('aria-label'))
    const labels = Array.from(el.labels ?? [], (node) => {
      const copy = node.cloneNode(true) as HTMLElement
      copy.querySelectorAll('select,textarea,input,[aria-hidden=true]').forEach((n) => n.remove())
      return clean(copy.textContent)
    }).join(' ')
    const name = aria || clean(labels)
    if (name === label && label) primary.push(el)
    else if (!name && placeholder && clean(el.placeholder) === placeholder) fallback.push(el)
  }
  const candidates = primary.length ? primary : fallback
  if (candidates.length > 1) throw new Error('录制的输入框有多个匹配项，请检查定位器。')
  const el = candidates[0]
  if (
    !el ||
    el.matches(':disabled,[readonly],[aria-disabled=true]') ||
    !['text', 'search', 'url', 'email', 'tel', 'number', 'textarea'].includes(el.type) ||
    /pass(word)?|secret|token|credential|cookie|api.?key|authorization|private.?key|one.time.code|cc-|密码|口令|令牌|卡号|验证码|密钥/i.test(
      [el.id, el.name, el.autocomplete, el.placeholder, label].join(' '),
    )
  )
    return null
  return el
}

// null means "still changing". An empty, settled result is valid.
export function recordedText(root: Element) {
  const busy = (node: Element) =>
    node.getClientRects().length &&
    getComputedStyle(node).visibility === 'visible' &&
    (node.getAttribute('aria-busy') === 'true' ||
      /^(?:loading|searching|processing|查询中|加载中|处理中|正在查询|正在加载)[.。…\s]*$/i.test(
        (node as HTMLElement).innerText?.trim() ?? '',
      ))
  const marker = 'output,[role=status],[aria-busy=true]'
  if (
    !root.isConnected ||
    (root.matches(marker) && busy(root)) ||
    Array.from(root.querySelectorAll(marker)).some(busy)
  )
    return null
  return (root as HTMLElement).innerText ?? root.textContent ?? ''
}
