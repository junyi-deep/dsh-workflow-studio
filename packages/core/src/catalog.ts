type Field = {
  title: string
  type?: string
  description?: string
  default?: unknown
  enum?: string[]
  minimum?: number
  maximum?: number
  'x-resource'?: string
}
type Fields = Record<string, Field>
const str = (title: string, description?: string, value?: string): Field => ({
  title,
  type: 'string',
  description,
  default: value,
})
const num = (title: string, value: number, minimum = 0, maximum = 86400000): Field => ({
  title,
  type: 'integer',
  default: value,
  minimum,
  maximum,
})
const bool = (title: string, defaultValue = false): Field => ({ title, type: 'boolean', default: defaultValue })
const choice = (title: string, ...options: string[]): Field => ({
  title,
  type: 'string',
  enum: options,
  default: options[0],
})
const resource = (title: string, key: string): Field => ({ title, type: 'string', 'x-resource': key })
const obj = (title: string, description?: string): Field => ({ title, type: 'object', description })
const list = (title: string, description?: string): Field => ({ title, type: 'array', description })
const model = resource('模型', 'models')
const credentialId = resource('凭据', 'credentials')
const path = str('相对路径', '仅允许访问工作区数据目录内的文件')
const condition = str('条件表达式', '可使用 input、比较和逻辑运算符', 'input != null')
const ai = {
  model,
  provider: str('提供方'),
  systemPrompt: str('系统提示词'),
  temperature: { type: 'number', title: '采样温度', minimum: 0, maximum: 2 },
  maxTokens: num('最大输出 Token', 1024, 1, 1000000),
  parameters: obj('其他参数'),
}
const url = str('目标 URL', '使用 http 或 https，支持 {{input.url}}')
const locator = obj('元素定位器', '例如 {"kind":"getByText","value":"登录"}')
const options = obj('浏览器选项')
const value = { title: '输入值' }
export function requiresBrowserLocator(operation: unknown): boolean {
  return (
    typeof operation === 'string' &&
    [
      'click',
      'double-click',
      'type',
      'fill',
      'check',
      'select',
      'upload-file',
      'download-file',
      'extract-elements',
    ].includes(operation)
  )
}
const browserFields: Record<string, Fields> = {
  open: { url },
  navigate: { url },
  click: { locator },
  'double-click': { locator },
  type: { locator, value, credentialId, credentialField: str('凭据字段') },
  fill: { locator, value, credentialId, credentialField: str('凭据字段') },
  select: { locator, value },
  check: { locator, value: bool('选中', true) },
  wait: { locator, value },
  screenshot: {},
  'extract-text': { locator },
  'extract-elements': { locator },
  evaluate: { value: str('脚本') },
  scroll: { value },
  'upload-file': {
    locator,
    value: { title: '文件路径', description: '浏览器数据目录中的单个路径或路径数组，最多 20 个文件' },
  },
  'download-file': { locator },
  'close-page': {},
}
const entries: Record<string, [string, Fields?, string[]?]> = {
  'manual-trigger': ['手动运行并接收输入数据'],
  'schedule-trigger': [
    '按指定时区和 Cron 表达式启动',
    {
      cron: str('Cron 表达式', '分钟、小时、日期、月、星期', '0 9 * * 1-5'),
      timezone: str('时区', '默认使用工作流时区'),
    },
    ['cron'],
  ],
  'event-trigger': ['订阅指定名称的工作区事件', { event: str('事件名称') }, ['event']],
  'interval-trigger': ['按固定时间间隔启动', { intervalMs: num('执行间隔（毫秒）', 60000, 1000) }],
  'webhook-trigger': ['接收外部 Webhook 请求'],
  'file-trigger': ['监听文件变化', { path, debounceMs: num('防抖时间（毫秒）', 250, 50, 5000) }, ['path']],
  if: ['根据表达式结果选择真或假分支', { condition }, ['condition']],
  switch: [
    '从最多 20 个条件中选取第一个匹配分支',
    {
      value: str('匹配表达式', undefined, 'input'),
      cases: list('分支条件', '例如 [{"value":1,"branch":"case0"}]'),
    },
    ['cases'],
  ],
  loop: ['遍历数组，每次处理一个元素', { items: { title: '数组或模板', description: '默认读取上游输入' } }],
  for: ['按次数循环，循环体连回 next 端口', { count: num('循环次数', 3, 0, 100000) }, ['count']],
  while: [
    '只要条件成立就继续执行',
    { condition: str('循环条件', '可使用 iteration', 'iteration < 3') },
    ['condition'],
  ],
  break: ['退出当前循环'],
  continue: ['跳过本次剩余步骤'],
  merge: ['合并多个分支的值', { mode: choice('合并方式', 'array', 'object') }],
  join: ['汇合多个分支，按来源输出结果', { mode: choice('汇合策略', 'all', 'first') }],
  parallel: ['将同一输入分发给多个分支'],
  filter: ['保留符合条件的数组项', { condition: str('筛选条件', '可使用 item 和 index', 'item != null') }],
  map: ['把每一项映射成新的值', { expression: str('映射表达式', '可使用 item 和 index', 'item') }],
  delay: ['等待指定时间后继续', { ms: num('延迟（毫秒）', 1000) }],
  wait: [
    '等待外部信号或指定时间',
    { key: str('信号名称', '默认为节点 ID'), until: str('等待至', 'ISO 8601 日期时间，设置后无需信号') },
  ],
  end: ['结束分支并返回结果'],
  'error-handler': ['接收错误分支并标记为已处理'],
  'human-approval': ['暂停流程，等待人工同意或拒绝', { message: str('审批说明') }],
  json: [
    '在 JSON 文本和数据之间转换',
    { operation: choice('操作', 'parse', 'stringify'), space: num('缩进空格', 2, 0, 10) },
  ],
  csv: [
    '解析或生成带列名的 CSV 表格',
    {
      operation: choice('操作', 'parse', 'stringify'),
      delimiter: str('分隔符', undefined, ','),
      headers: list('列名'),
    },
  ],
  template: ['插入动态数据或构造结构化输出', { template: { title: '输出模板', default: '{{input}}' } }],
  'knowledge-search': [
    '从文档列表或本地文件中检索',
    { path, documents: list('文档列表'), query: str('检索词'), limit: num('返回条数', 5, 1, 100) },
  ],
  'data-transform': [
    '依次执行取值、移除、赋值或表达式操作',
    { operations: list('转换步骤', '例如 [{"type":"pick","fields":["id"]}]') },
    ['operations'],
  ],
  'file-read': ['读取工作区内的文件', { path, encoding: choice('编码', 'utf8', 'base64') }, ['path']],
  'file-write': ['写入工作区内的文件', { path, append: bool('追加到文件末尾') }, ['path']],
  sqlite: [
    '执行参数化 SQLite 查询',
    {
      path,
      query: str('SQL 语句'),
      parameters: list('绑定参数', 'SQL 中使用 ? 占位，按顺序绑定值，例如 ["{{input.sku}}", "{{env.quantity}}"]'),
      limit: num('最大行数', 1000, 1, 100000),
      write: bool('允许写入'),
    },
    ['path', 'query'],
  ],
  subworkflow: [
    '调用另一个工作流并等待完成',
    { workflowId: resource('子工作流', 'workflows'), input: { title: '传入值' }, output: { title: '输出映射' } },
    ['workflowId'],
  ],
  http: [
    '发送 HTTP 请求并返回状态、响应头和正文',
    {
      method: choice('请求方法', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'),
      url,
      query: obj('查询参数'),
      headers: obj('请求头'),
      credentialId,
      auth: choice('认证方式', 'auto', 'bearer', 'basic', 'api-key', 'oauth2', 'cookie', 'custom'),
      authHeader: str('凭据请求头', 'API Key 默认为 X-API-Key'),
      bodyType: choice('正文格式', 'json', 'text', 'form', 'multipart'),
      body: { title: '请求正文', description: '表单以对象填写。文件使用 { filename, base64, type }' },
      failOnStatus: bool('非 2xx 响应视作失败', true),
    },
    ['url'],
  ],
  model: [
    '通过宿主模型生成文本或 JSON',
    { ...ai, userPrompt: str('用户提示词'), outputFormat: choice('输出格式', 'text', 'json') },
  ],
  'ai-decision': ['输出判断、依据与置信度', { ...ai, rule: str('判断规则'), prompt: str('附加提示词') }],
  agent: [
    '在宿主代理中执行任务',
    {
      parentId: resource('父会话', 'parents'),
      agent: resource('代理', 'agents'),
      model,
      prompt: str('任务指令'),
      tools: list('允许的工具'),
      skills: list('可用技能'),
      maxTurns: num('最大轮次', 10, 1, 100),
    },
    ['agent'],
  ],
  skill: [
    '调用宿主注册的技能',
    { parentId: resource('父会话', 'parents'), skill: resource('技能', 'skills'), parameters: obj('调用参数') },
    ['skill'],
  ],
}
export function nodeCatalog(type: string, name: string) {
  let [description, properties = {}, required = []] = entries[type] ?? [name]
  if (type.startsWith('code-')) {
    description = '按工作台设置运行代码，通过 input 读取输入并用 return 返回结果'
    properties = {
      code: str('代码', '通过 input 读取输入，使用 return 返回结果', 'return input'),
      memoryMb: num('内存（MB）', 128, 64, 512),
    }
    required = ['code']
  }
  if (type === 'browser-script') {
    description = '选择已录制的脚本或打开录制器新建。相同会话的脚本可接续操作同一页面。'
    properties = {
      scriptId: resource('浏览器脚本', 'browserScripts'),
      scriptVersion: { type: 'integer', title: '脚本版本', minimum: 1 },
      bindings: obj('敏感字段凭据'),
      pageGroup: str('浏览器会话', '本次工作流中同名会话共享页面，并行分支建议使用不同名称。', 'default'),
    }
    required = ['scriptId', 'scriptVersion']
  } else if (type === 'browser' || type.startsWith('browser-')) {
    const op = type.slice(8)
    description = '使用独立的浏览器会话操作网页'
    properties = {
      ...(op
        ? browserFields[op]
        : {
            operation: choice('操作', ...Object.keys(browserFields)),
            url,
            locator,
            value,
            credentialId,
            credentialField: str('凭据字段'),
          }),
      options,
    }
    required = op === 'navigate' ? ['url'] : requiresBrowserLocator(op) ? ['locator'] : []
  }
  const defaultConfig = Object.fromEntries(
    Object.entries(properties)
      .filter(([, field]) => field.default !== undefined)
      .map(([k, field]) => [k, field.default]),
  )
  return { description, configSchema: { type: 'object', properties, required }, defaultConfig }
}
