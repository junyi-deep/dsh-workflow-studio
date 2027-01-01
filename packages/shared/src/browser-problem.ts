// Only pass a short, known diagnosis to the user. Never echo arbitrary guest
// errors, DOM content, query strings or a failed command's input.
export function browserProblem(code: unknown) {
  if (typeof code !== 'string') return
  if (/^PAGE_HTTP_[45]\d{2}$/.test(code)) {
    const status = code.slice(-3)
    const tip =
      status === '429'
        ? '请求过于频繁，请稍后再试。'
        : ['401', '403'].includes(status)
          ? '请核对网页访问权限或登录状态。'
          : status === '404'
            ? '请核对网页地址。'
            : '请检查页面是否可用。'
    return '网页返回 HTTP ' + status + '。' + tip
  }
  switch (code) {
    case 'RECORDED_ROUTE_TIMEOUT':
      return '没有跳转到录制的网址，请检查上一步操作。'
    case 'RECORDED_TARGET_AMBIGUOUS':
      return '匹配到多个目标，请缩小定位范围或重录这一步。'
    case 'RECORDED_TARGET_TIMEOUT':
      return '未找到可用的目标，请检查页面状态或重录这一步。'
    case 'RECORDED_PENDING':
      return '网页结果仍在加载，请检查网络连接和查询条件。'
    case 'DESKTOP_LOAD_FAILED':
      return '内置浏览器无法加载网页，请检查网址或网络连接。'
  }
}
