# DSH Workflow Studio：Phase 0 技术调研

> 此文档保留最初的技术调研。DSH 0.4 工作区环境、Skill 调用和兼容性验收见[当前验证记录](../DEVELOPMENT_PROGRESS.md)和[升级测试](TEST_PLAN.md#宿主兼容与升级)。
>
> 调研日期 2026-12-27
> 目标基线：DeepSeek Harness（DSH）`0.3.0-rc.5`
> 文档性质：基于官方标签源码与 npm 发布包的静态技术调研；**不是实机集成验收报告**。本文主体保留 Phase 0 当时结论，当前实现与验证状态以 `DEVELOPMENT_PROGRESS.md` 为准。
> 结论：**Conditional-Go（有条件继续）**。DSH 能承载插件界面、模型、工具、Agent 与部分浏览器自动化，但 Workflow Studio 的确定性执行内核、运行持久化、审批恢复、加密凭据中心、任意代码隔离和录制器仍需项目自行实现或引入明确的适配组件。
>
> 0.2.0 实现说明见[架构](ARCHITECTURE.md)和 [Copilot 引用与预览](COPILOT.md)。工作台从 DSH 侧栏打开，Copilot 通过 `ctx.llm.stream` 调用模型。用户可用 `@` 引用当前草稿中的节点、工作流库中的工作流及其节点、可用的节点类型。Agent 和 Skill 节点仍使用父会话解析资源。下文对 Session 持久化的调研仅描述宿主能力，Copilot 无需订阅会话事件。

## 1. 执行摘要

### 1.1 可以继续建设的部分

1. DSH 的 Cordis 插件、bundle patch、Host／Client 分包、webServer、React Slots 与设置体系，足以作为 Workflow Studio 的集成外壳。
2. `ctx.llm` 可支撑 Model 和 Copilot。`ctx.tools`、`ctx.agents` 和 `ctx.subagents` 可支撑宿主工具、Agent 与受控子任务。Workflow Runtime 仍需处理输入输出约束、超时、取消、预算和持久化。
3. DSH 的实验性 Playwright MCP 可复用于 **AI 驱动的浏览器任务**；它不等于 Workflow 节点可直接调用的稳定 Playwright SDK。
4. Session 的持久事件可用于 Agent 对话审计与回放，不应重复实现一套 Agent 对话协议。

### 1.2 不能假设已经存在的部分

1. **没有现成的可视化 DAG Runtime**：DSH 的 `@deepseek-ai/dsh-tool-workflow` 是让模型编写 JavaScript、扇出 subagent 并返回 JSON 的模型工具，不提供本产品所需的节点级状态机、版本固定和崩溃恢复。
2. **Session 不是 Workflow Run**：没有工作流节点状态、幂等键、租约、调度队列或副作用去重语义。
3. **Skill 不是普通函数**：没有原生 `executeSkill(name, args)`；模型工具返回的是 Skill 指令正文，需由 Agent 解释和执行。
4. **内部 Browser Sidebar 不是 Browser Automation SDK**：没有通用 locator、evaluate、上传、下载、截图或 Recorder API，也不能承诺接管已有 Sidebar tab。
5. **审批 Promise 不是可恢复人工节点**：授权仅在尚未结束的 Agent 轮次内有效，不跨进程恢复。
6. **本地凭据文件不是加密存储**：文件权限不能替代加密；同 UID 的工具进程仍可能读取明文。
7. **DSH 文件沙箱不是完整代码执行沙箱**：其策略只管控文件系统效果，不覆盖完整的网络、CPU、内存和进程隔离。

### 1.3 版本结论：0.3 与 0.0.1 不可混用

用户提供的 `@deepseek-ai/dsh-client-ui-slots@0.0.1-rc.1` 和 `@deepseek-ai/dsh-tools@0.0.1-rc.1` 与 `dsh@0.3.0-rc.5` **不是同代接口**。目标标签中的 slots／tools 包版本均为 `0.3.0-rc.5`。

因此实现必须锁定以下同代组合：

- `@deepseek-ai/dsh@0.3.0-rc.5`
- `@deepseek-ai/dsh-client-ui-slots@0.3.0-rc.5`
- `@deepseek-ai/dsh-tools@0.3.0-rc.5`
- 标签 `dsh-v0.3.0-rc.5` 中的对应源码与内部包

旧版 `.reference/yi-ui/` 的 `dsh/index.js` 只能视为历史调用示例，不能据此推导完整 SDK、生命周期或浏览器能力。

## 2. 调研范围、证据与版本固定

### 2.1 证据等级

| 等级 | 含义 | 本文使用方式 |
|---|---|---|
| A | 目标 Git 标签中的源码、类型声明、官方文档 | API 签名和行为约束的主要依据 |
| B | 与标签一致的 npm 发布包及 `package.json`／`.d.ts` | 验证实际发布内容、exports 和版本 |
| C | 主分支后续源码 | 只用于观察漂移，不作为 0.3 实现依据 |
| D | Yi UI 旧示例 | 仅作历史参考，不支撑能力结论 |
| 未验证 | 需要真实 DSH、浏览器或进程环境才能确认 | 明确列入验证清单，不写成已通过 |

本文代码签名保留关键参数和返回类型，部分复杂泛型以说明代替；实现时仍应以固定标签中的完整声明为准。

### 2.2 固定源码坐标

- 目标标签：`dsh-v0.3.0-rc.5`
- 提交：`42235f1263a2e7bd2e07617d27f498dcbb77a261`
- 提交时间：`2026-12-23T14:40:44+08:00`
- 官方源码基址：<https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.3.0-rc.5>
- Node engines：`^24.22.3 || >=26.13.1`
- 本地只读材料：`.reference/official/deepseek-harness-0.3.0-rc.5/`
- 后续漂移观察：主仓库提交 `a27af8b2726eccfcbdbffc1c79b5100248bb81bc`，根版本 `0.4.0-rc.1`；不得混入 0.3 基线。

下文“源码路径”均相对于上述目标标签。对应官方文件 URL 可由以下前缀拼接：

`https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/<path>`

### 2.3 npm 包与校验值

| 包 | 版本 | npm `dist.shasum`（SHA-1） | 本地下载 tgz SHA-256 |
|---|---:|---|---|
| `@deepseek-ai/dsh` | `0.3.0-rc.5` | `53759ab96cf5b5e14112cf0b37bb887a01b6ba3b` | `ddae093cb441714092e8c32693771e16dbaafdf4a736d9c63be2389371b247d7` |
| `@deepseek-ai/dsh-client-ui-slots` | `0.0.1-rc.1` | `68be1ddab025b79682d6c6e89b2b06d8ab344c03` | 未记录 |
| `@deepseek-ai/dsh-tools` | `0.0.1-rc.1` | `4bd287147e4445c7d514eceacbebc94cb305f9a7` | 未记录 |
| `@deepseek-ai/dsh-client-ui-slots` | `0.3.0-rc.5` | `161c77ef53a72c4b9d2cafc4f424ded8aa2a94e8` | `b72ec5ec3d46b639244c784054d710e06600ee9d56ae61460f24d3ca37747066` |
| `@deepseek-ai/dsh-tools` | `0.3.0-rc.5` | `932053ff1334819e678c3d9cf44ebafd4bcda55d` | `62fdbf1e37ee98ccfdfb2f9e86c25dba0f93fed29df64c6895f17a04b67cf415` |

这些值用于确认本次调研材料，不代替项目 lockfile 和供应链校验。旧版包只保留作代际比较。

## 3. 插件、bundle 与生命周期

**主要证据：**

- `docs/user/develop/basic/index.zh.md`
- `docs/user/develop/basic/publish.zh.md`
- `docs/cookbook/extension-cookbook.zh.md`
- `docs/cordis-primer.zh.md`

### 3.1 插件注册形式

命名导出形式：

```ts
export const name = 'my-plugin'
export const inject = ['tools']

export function apply(ctx: Context, config?: Config) {
  // 注册服务、路由、工具和清理逻辑
}
```

也支持默认导出 `{ name, inject, apply(ctx) }`，以及 `Service` 子类。插件注册属于 Cordis effect，卸载时应自动清理注册项；额外资源通过 `ctx.effect()` 返回 disposer，不能依赖进程退出才释放。

**适配策略：**

- 一个 Host 入口负责 Runtime、数据库、调度器、webServer 和 DSH 服务适配。
- 一个 Client 入口负责 React 设计器、Dashboard、Execution Center 和 Inspector。
- 所有计时器、订阅、队列消费者、子进程和数据库连接都纳入插件 effect 生命周期。
- 配置 schema 必须显式声明，并区分普通配置、secret 引用和运行时状态。

### 3.2 bundle 不是单个 `index.js`

bundle 是 npm 包加 patch 层。示意 `package.json`：

```json
{
  "type": "module",
  "main": "index.js",
  "files": ["index.js", "cordis.patch.yml"],
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" }
  },
  "engines": {
    "dsh": ">=0.3.0-rc.5 <0.4.0"
  }
}
```

`dsh.bundle.patch` 可以是字符串或有序字符串数组。patch 应用顺序为：

1. profile 中 bundles 的顺序；
2. profile 自身 patch；
3. `$DSH_HOME/cordis.patch.yml`；
4. argv 中的 `--patch`。

同一 id 的后层覆盖前层，并替换整行 config，**不是深合并**。没有 `dsh.bundle` 的包只是依赖，不会自动激活为层。

官方安装／检查示例：

```bash
dsh plugin --profile demo add ./hello-plugin
dsh --profile demo --dump-config
```

本机没有 dsh CLI，上述命令未执行；真实 tarball 安装和 patch 结果属于 Phase 1 阻断验证项。

### 3.3 Cordis 事件语义

已核实的分发模式为 `emit`、`waterfall`、`parallel`、`serial`、`bail`。其中 waterfall 监听器接收 `(...args, next)`，协作者必须调用 `next()`，否则形成短路。

**Event Trigger 适配：**只订阅白名单中的已声明事件，逐项固定事件名、payload、scope 和分发模式；不得假设存在“订阅所有 Cordis 事件并自动转 webhook”的通用接口，也不得让 Workflow 监听器意外截断 waterfall 链。

## 4. Host／Client 集成边界

**主要证据：**

- `docs/subsystems/client-modules.zh.md`
- `docs/cookbook/adding-a-settings-card.zh.md`
- `packages/client/README.zh.md`
- `packages/host/README.zh.md`
- `packages/client/tsdown.client.ts`

### 4.1 包结构与加载限制

Host 是 Node 平面，Client 是浏览器平面。带浏览器半侧的包需要同时提供 `.` 与 `./client` exports，并声明 `dsh.client`。Host 扫描 Loader 中含 `dsh.client` 的包，通过 `/plugins` 提供客户端 bundle，并生成 `window.__DSH_BOOT__`。

关键限制：

- **只有裸包名 Loader 行会挂接浏览器半侧，子路径 Loader 行不会。**
- `./client` 必须是 lazy-CJS factory，不是任意 ESM React 入口。
- 官方 `clientBundle` tsdown 预设位于 `packages/client/tsdown.client.ts`，但没有作为独立公共构建包发布；树外插件需复刻其构建约定。
- React 组件不直接接收 Cordis `ctx`。Host 服务引用应留在 `apply` 闭包，通过 callback、store 或 observable 注入。

这意味着“写一个 React 页面再 import 进去”不足以完成集成。lazy-CJS 构建、裸包名加载、`/plugins` 产物和 Slots 注册必须在真实 DSH 上先做最小 spike。

### 4.2 Slots 的真实类型边界

0.3 发布包 `@deepseek-ai/dsh-client-ui-slots@0.3.0-rc.5` 的 manifest 证实：

```json
{
  "main": "lib/index.js",
  "types": "lib/types/client/index.d.ts",
  "exports": {
    ".": {
      "types": "./lib/types/client/index.d.ts",
      "default": "./lib/index.js"
    },
    "./client": {
      "types": "./lib/types/client/index.d.ts",
      "default": "./lib/client.js"
    }
  }
}
```

类型定义位于 `packages/client/ui-slots/src/index.ts`，发布包中对应 `lib/types/client/index.d.ts`。核心类型：

```ts
type SlotKind = 'single' | 'list' | 'keyed' | 'chain' | 'hoc'
type SlotScope = 'root' | 'session-maybe' | 'session'

// SlotCore 的实际注册接口是带泛型约束的重载；以下只保留调用形状。
register(options, component): () => void
```

工作台通过以下两个 Slots 注册面板和侧栏入口。

```ts
ctx.slots.inject('main', () =>
  ctx.slots.register(
    { name: 'main', key: id, inject: () => ({ close: () => ctx.layout.selectPanel(null) }) },
    StudioPanel,
  ),
)
ctx.slots.inject('sidebar.panellist', () =>
  ctx.slots.register({ name: 'sidebar.panellist', id, order: 14, label: () => label }, StudioIcon),
)
```

必须使用 `ctx.slots.inject()` 让贡献跟随 owner 生命周期。`register()` 返回幂等 disposer；卸载会移除贡献并折叠其声明的子 Slots。相同 cell 的默认 priority 冲突会抛错，不能依赖“后注册自然覆盖”。

**适配策略：**

- 新功能优先使用新的 list／hoc `id` 或 keyed `key`，避免抢占已有 `single`。
- 工作台展开与还原时保留同一面板，避免丢失未保存的画布内容。
- UI 通过 `inject`、store 和 observable 获取 Runtime 数据，不直接持有 Node 服务。
- 组件错误边界、scope、store 生命周期和卸载行为纳入 Client spike。

### 4.3 设置 schema

官方支持 Schemastery `Volatile`、跨字段 `.check()`、`role('secret')`，例如：

```ts
z.number().step(1).min(0).default(3).volatile()
```

`role('secret')` 只阻止值进入表单响应，**不表示加密存储**。Workflow Studio 设置中应保存 credentials 引用，而非把 API Key 当普通表单字段持久化。

## 5. webServer：API、webhook 与认证边界

**主要证据：**

- `docs/subsystems/web-server.zh.md`
- `packages/host/webserver/src/index.ts`

真实路由类型与注册接口：

```ts
type WebRouteKind = 'exact' | 'prefix'

interface WebRoute {
  kind: WebRouteKind
  path: string
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    peer?: PeerScope,
  ) => void | Promise<void>
  auth?: WebAuthenticationRule
}

type WebResource = (
  request: Request,
  peer?: PeerScope,
) => Promise<Response>

interface WebResourceRoute {
  kind: WebRouteKind
  path: string
  resource: WebResource
  auth?: WebAuthenticationRule
}

ctx.webServer.register(route: WebRoute | WebResourceRoute): () => void
ctx.webServer.registerUpgrade(route: WebUpgradeRoute): () => void
ctx.webServer.registerFallback(...): () => void
ctx.webServer.readResource(request: Request, peer: PeerScope): Promise<Response>
ctx.webServer.tapIndex(transform: (html: string) => string): () => void
```

相关事件：

```ts
'webserver/request'(req, res, next): Promise<void>
'webserver/upgrade'(req, socket, head, peer, next): Promise<void>
'webserver/authorize'(request, policy): WebAdmission | undefined
'webserver/index-inject'(table, peer): void
'webserver/entry-url'(baseUrl, entries): void
```

行为限制：

- 匹配顺序为 exact → 最长 prefix → 唯一 fallback。
- 默认 `auth: 'required'`，其他规则包括 `anonymous`、`deny`。
- 重复 `(kind, path)` 会抛错。
- `resource` 只接受 GET／HEAD；Workflow CRUD 和 webhook 的 POST、PUT、DELETE 等必须使用 `handler`。
- 匿名路由仍受 Connection 的 Host／Origin 检查。

**适配策略：**

- 使用 `/api/workflow-studio` prefix 承载受认证的 Workflow CRUD、运行控制和 Inspector 数据接口。
- webhook 使用独立精确路由或受控子前缀；即使允许匿名，也必须另加签名、时间窗、重放保护和 body 限制。
- 不另起一个绕过 DSH 认证和 Origin／Host 检查的 HTTP 服务。
- 路由返回统一错误模型；内部异常和凭据不得回显到响应或日志。

## 6. Tools、LLM、Skill 的复用边界

### 6.1 Tools

**主要证据：**`packages/core/tools/src/index.ts` 及目标标签中的工具开发文档。

```ts
ctx.tools.register(tool: ToolDefinition): () => void
ctx.tools.get(name: string, scope?: ScopeKey): ToolDefinition | undefined
ctx.tools.getAll(scope?: ScopeKey): readonly ToolDefinition[]
ctx.tools.execute(input: ToolBatchInput): Promise<ToolBatchResult>
ctx.tools.restrict(filter: ToolRestriction): () => void
ctx.tools.guard(guard: ToolGuard): () => void
```

工具定义采用：

```ts
defineTool({
  name,
  description,
  parameters,
  output: { schema, render, presentationMeta },
  execute(args, exec) {},
})
```

`execute` 返回符合 `output.schema` 的规范 JSON；`render(args, value)` 生成提供给模型的内容。实现必须遵守 `exec.signal`，同进程代码只能做到协作取消。事件包括 `tools/pre-execute`、`tools/execute`、`tools/post-execute`、`tools/result`、`tools/change`；`guard()` 在 pre-execute／approval 之后作单调拒绝。

**适配策略：**

- 当前 Copilot 将 `create_workflow`、`update_workflow`、`validate_workflow` 等操作交给工作台服务解析，未向 `ctx.tools` 注册这些操作。
- 模型返回结构化结果。工作台校验结构和语义，写入前展示差异并要求用户确认。
- 不在 `defineTool.execute()` 内运行完整确定性 Workflow Runtime，避免把模型工具调用生命周期与长任务生命周期耦合。
- Runtime 如调用既有工具，必须显式处理 batch 结果、权限、超时、取消和审计。

### 6.2 LLM

**主要证据：**`packages/llm/llm/src/index.ts`、`packages/llm/llm-retry/` 与模型子系统文档。

```ts
ctx.llm.listProviders(): LlmProviderInfo[]
ctx.llm.listModels(provider: string): Promise<LlmModelInfo[]>
ctx.llm.isModelInCatalog(provider: string, model: string): Promise<boolean>
ctx.llm.resolveModelInfo(
  provider: string,
  model: string,
  signal?: AbortSignal,
): Promise<LlmResolvedModelInfo>
ctx.llm.stream(options: GenerateOptions): AsyncIterable<StreamChunk>
ctx.llm.prepareCall(
  config: LlmCallConfig,
  signal?: AbortSignal,
  configure?: ConfigureCall,
): Promise<PreparedLlmCall>
ctx.llm.registerAdapter(
  providers: string[],
  adapter: LlmAdapter,
): AdapterRegistrationHandle
```

`GenerateOptions` 包括 provider、model、reasoningEffort、messages、system、tools、toolHistory、temperature、maxTokens、stop、signal、sessionId、purpose。`StreamChunk` 类型为：

```text
block-start | text-delta | reasoning-delta | tool-call-delta |
block-end | usage | finish
```

usage 在 finish 之前。核心一次流只进行一次 provider 尝试；重试由 `dsh-llm-retry` 在 Agent 步骤边界负责。通用接口没有 `tool_choice`、`top_p`、penalty、`response_format` 等全提供者统一选项。

**Model Node 适配：**

- 从 `listProviders()`／`listModels()` 动态构建模型目录，不硬编码模型清单。
- 自行聚合流、保存最终文本／tool calls，并记录 usage、finish 和取消原因。
- JSON 输出必须自行做 JSON Schema 校验与有限修复，不能声称核心接口保证结构化输出。
- 超时、重试、指数退避和预算由 Runtime 控制；重试前明确副作用与 token 成本。
- provider 私有能力通过适配配置暴露，不伪装成跨 provider 通用参数。

### 6.3 Skill：必须采用 Agent-mediated 调用

**主要证据：**`packages/skill/skill/src/index.ts` 与 `tool-skill` 实现。

```ts
ctx.skills.registerProvider(
  create: (control: SkillProviderControl) => SkillProvider,
): () => void
ctx.skills.register(skill: SkillRegistration): () => void
ctx.skills.list(options?: SkillViewOptions): Promise<SkillSummary[]>
ctx.skills.snapshot(options?: SkillViewOptions): Promise<SkillCatalogSnapshot>
ctx.skills.get(
  name: string,
  options?: SkillViewOptions,
): Promise<SkillDefinition | undefined>
```

`SkillViewOptions` 含 `cwd?`、`host?`、`signal?`、`scope?`；`SkillDefinition` 含 name、description、invocation、provider、`resourceBase?`、content 等。

`tool-skill` 注册的模型工具名为 `skill`，输入只有精确 `name`，输出包含 name、provider、resourceBase 和 **完整指令正文 content**。目录通过持久用户消息注入；`/name` 是用户显式指令注入。调用策略有 `modelInvocable` 与 `userInvocable`。

文件系统来源仅发现 `<root>/<name>/SKILL.md` 和 `<root>/<name>.md`，不递归发现任意嵌套 `**/SKILL.md`。

**结论与适配：**

- 不存在可直接传入业务参数并返回结构化结果的 `executeSkill(name, args)`。
- Workflow Skill Node 降级为“Agent-mediated skill invocation”：列出并选择 Skill，构造包含上下文与参数的 Agent 任务，由 Agent 加载 Skill 后执行。
- 节点输出必须标记为非确定性；如需结构化结果，应另行约定输出 schema、校验和失败处理。
- 不承诺 Skill 一定产生特定副作用、一定调用某工具或在固定轮数内结束。

## 7. Agent、Subagent 与执行预算

**主要证据：**`packages/core/agent/src/index.ts`、`packages/core/agent-loop/`、`packages/subagent/subagent/src/index.ts` 和对应子系统文档。

### 7.1 Agent 生命周期

```ts
ctx.agents.create(options: CreateAgentOptions): Promise<AgentHandle>
ctx.agents.resume(options: ResumeAgentOptions): Promise<AgentHandle>
ctx.agents.createFromData(
  data: SessionData,
  options: CreateAgentFromDataOptions,
): Promise<AgentHandle>
ctx.agents.get(id: SessionId): Agent | undefined
ctx.agents.list(): Agent[]

type AgentHandle = {
  agent: Agent
  dispose(): Promise<void>
}
```

消息与取消接口：

```ts
agent.followup(message: UserMessage): void
agent.steer(message: UserMessage): void
agent.inject(message: UserMessage): void
agent.send(message: UserMessage, target: InboxTarget, wakeup: boolean): void
agent.cancel(cause: AgentCancelCause, options?: CancelOptions): void
agent.whenIdle(): Promise<void>
```

`cancel()` 默认清收件箱，`keepInbox: true` 可保留。`whenIdle()` 表示整个 Agent 停稳，不能自动等同于某一条消息的运行句柄。

`dsh-agent-loop` 只有 `maxParallelToolCalls` 配置，默认 10，**没有内置轮次预算**。因此最大执行轮数、墙钟超时、token／成本预算必须由 Workflow Runtime 通过 `agent/turn-stopping`、取消与自身状态机实现。

### 7.2 Subagent 的 caller 模式

```ts
ctx.subagents.startActivation(
  spec: SubagentActivationSpec,
): Promise<SubagentActivation>
ctx.subagents.registerProvider(provider: SubagentProvider): () => void
ctx.subagents.getProvider(name: string): SubagentProvider | undefined
```

请求字段包括 provider、label、`name?`、prompt、parent、signal、delivery、`agentPreset?`、`agentOptions?`、`outputSchema?`、`maxDepth?`。

`delivery: 'caller'` 用于 Workflow 等调用方等待结果，不向父 Agent 注入通知。activation 返回 childId、name、`messageId?`、result 和 `dispose()`。`SubagentResult` 含 output、可选 structured、`diagnostic?`、stopReason。

限制：

- `outputSchema` 受 provider capability 限制，且不保证一定产生 structured。
- 外部后端通常只支持一次执行；本地 spawn／fork 才可能继续交互。
- 驻留、所有权和通知只在进程内，跨进程没有邮箱或租约协调。

**适配策略：**优先把一次性、受控 AI 子任务建模为 caller activation；保存 childId 与结果诊断，但仍须以 Workflow 自有 run／node id 作为权威状态。超时后执行 dispose／cancel，并处理“模型已产生外部副作用但结果尚未返回”的不确定状态。

## 8. Session 与 Workflow 持久化的分界

**主要证据：**`packages/core/session/src/index.ts`、`packages/session/session-persistence/src/index.ts` 及会话子系统文档。

Session 是 Agent 对话的仅追加事件日志。关键事件：

```ts
'session/event'(session: Session, event: SessionEvent): void
'agent/assistant-stream'(frame: AssistantStreamFrame): void
```

`session/event` 是 post-commit、fire-and-forget；`agent/assistant-stream` 是瞬态展示数据。回放应读取 Session 持久事件，而不是依赖瞬态流。

```ts
ctx.sessions.get(id: SessionId): Session | undefined
ctx.sessions.list(): Session[]
ctx.sessions.flush(session: Session): Promise<boolean>
ctx.sessions.prepare(data: SessionData, options: SessionConstructionOptions): Session
ctx.sessions.enter(session: Session): () => void
ctx.sessions.announce(session: Session): void
```

`Session.readEvents()` 是当前推荐读取方式；`eventAt()`、`snapshotEvents()`、`ownEvents()` 已弃用，新代码不应使用。

```ts
ctx.sessionPersistence.create(header, options?): Promise<SessionHandle>
ctx.sessionPersistence.open(
  id,
  'read' | 'write',
  options?,
): Promise<SessionHandle>
ctx.sessionPersistence.stat(
  id,
  options?,
): Promise<SessionPersistenceSnapshot | undefined>
ctx.sessionPersistence.list(
  options?,
): Promise<readonly SessionPersistenceSnapshot[]>
ctx.sessionPersistence.flush(): Promise<void>
```

`SessionHandle` 提供 read／append／flush／close。append 只是尽力而为，**只有 flush 是崩溃持久性屏障**。崩溃恢复会追加合成 closer，而不是继续未闭合的部分轮次。JSONL 是默认格式，SQLite provider 可选；没有通用删除／保留接口，list 也没有通用分页过滤。

### Workflow Studio 必须自有的持久化

建议使用独立 SQLite 数据库或明确隔离的表，至少包括：

- `workflow`、`workflow_version`：定义、schema 版本、发布版本、校验结果；
- `run`、`node_run`：状态机、尝试次数、输入输出引用、错误、时间戳；
- `trigger`、`schedule`、`event_cursor`：触发配置和游标；
- `wait_operation`：人工审批、外部回调、异步等待及恢复 token；
- `idempotency_key`、`side_effect_receipt`：副作用去重；
- `lease`、`queue_item`：并发、租约、心跳和过期回收；
- `artifact`、`audit_log`：大对象、截图、日志与审计元数据。

**运行启动时固定 Workflow Version 与节点配置。**恢复只重试可安全重试的步骤；已成功副作用通过幂等键和 receipt 防止重复。不能把 Session 的 append／flush 直接当成节点提交或副作用屏障。

## 9. 内部浏览器、实验性自动化与 Recorder

### 9.1 Sidebar Browser 的实际能力

**主要证据：**`packages/browser-use/browser-use/src/index.ts`、`packages/client/ui-sidebar-browser/`。实验后端位于 `packages/experimental/browser-use-playwright-mcp/` 和 `packages/experimental/browser-use-stagehand-native/`。

`ctx.browserUse` 本身只有：

```ts
get providerName(): BrowserUseProviderName | undefined
register(name: BrowserUseProviderName): () => Promise<void>
```

它不保存浏览器对象、页面、通用操作接口或 Session 列表。

右侧栏浏览器：

- Web 使用 sandboxed iframe，Desktop 使用 Electron `<webview>`。
- Client 可调用 `ctx.sidebarRight.openTab('browser', { params: { url } })`。
- 只接受 HTTP(S)，拒绝 file、脚本／data／blob、内嵌凭据和 DSH 自身 origin。
- 不向页面注入 Electron／Node。
- 不注册模型工具或 Session event。
- 没有 locator、evaluate、通用截图、上传、下载或录制 API。
- Cookie／storage 不跨应用重启保留，重开只保存标题和 URL。

因此 Sidebar 只能作为受控页面展示入口，不能作为通用 Browser Automation SDK。

### 9.2 实验性 Playwright MCP

包：`@deepseek-ai/dsh-experimental-browser-use-playwright-mcp`。

配置包括：

- `mode: 'launch' | 'attach'`
- `headless`
- `executablePath`
- `endpoint`
- `toolCallTimeoutMs`

工具名为 `mcp__playwright-mcp__<tool>`。每个活动 Session 使用独立连接；attach 独占一个 Session。

限制：

- 不接管已有活动 Agent，不重连。
- 取消不会撤销已发送的点击或导航。
- Session 日志不会恢复浏览器进程、Cookie 或页面。
- 仅 Chromium；工具 schema 跟随固定实验依赖，不承诺稳定。

### 9.3 实验性 Stagehand native

该后端同样仅支持 Chromium，使用单独配置的模型，不能复用 DSH 模型路由、凭据和用量统计；原生推理不接受 abort。因此它只能作为可选实验后端，不能成为确定性 Browser Node 的唯一依赖。

### 9.4 浏览器能力适配矩阵

| 能力 | DSH 原生现状 | Workflow Studio 策略 |
|---|---|---|
| Open／Navigate | Sidebar 可打开 URL；MCP 可由 Agent 导航 | 展示复用 Sidebar；自动化走 Browser Adapter |
| Click／Type | 实验性 MCP 可间接完成 | AI Agent 可复用；确定性节点使用受控 Playwright sidecar／显式 CDP |
| Locator 等待 | 无稳定直接 Locator API | 适配层实现并固定选择器、超时和错误语义 |
| Evaluate | Sidebar 无通用 evaluate | 仅在受控 Playwright／CDP 后端开放，并隔离权限 |
| Screenshot | 无 Sidebar 通用截图接口 | 适配层实现，产物写入 Artifact Store |
| Upload／Download | 无 Sidebar 通用 API | 适配层实现路径白名单、大小限制和审计 |
| 接管已有 Sidebar tab | 未提供 | 不支持；只能对明确支持的 attach 场景做独占适配 |
| Cookie 持久化 | Sidebar 不跨重启保留 | 自有受控 profile 或明确外部浏览器策略 |
| 多 Workflow 隔离 | 无现成工作流模型 | 默认独立 page／context，必要时独立 browser profile |
| Recorder | 无原生录制 API | 自有内容脚本、CDP 或 Playwright recorder spike |
| 生成 Playwright 风格脚本 | 可由 recorder 生成 | 只是输出格式，不等于 DSH 原生 Playwright 录制 |

默认不启动独立浏览器。确定性浏览器能力应声明后端能力矩阵，运行时按能力选择或明确报错，不能把“MCP 工具可能存在”当作 locator／upload／download 已可用。

## 10. 审批、凭据与沙箱

### 10.1 Approval

**主要证据：**`packages/interaction/user-approval/src/index.ts` 和审批子系统文档。

```ts
ctx.approval.request(req: ApprovalRequest): Promise<ApprovalOutcome>
ctx.approval.setPolicy(agent: Agent, policy: 'ask' | 'never'): void
ctx.approval.overrideOf(session: Session): ApprovalPolicy | undefined

type ApprovalOutcome =
  | 'allowed-once'
  | 'rejected'
  | 'cancelled'
  | 'unavailable'
```

只有 `allowed-once` 放行，其他结果 fail closed。限制包括：

- 请求必须处于尚未结束的 Agent 轮次内，空闲或轮次之间调用会抛错。
- 只有一次性授权，没有 allow-always、撤销或授权存储。
- 请求只有 agent、toolName、callId、reason、signal，不携带完整工具参数。
- 无内置通用应答者；待处理 Promise 和一次性授权不跨恢复。

**适配策略：**工具调用可复用 Approval；Human Approval 节点则由 Workflow Runtime 持久化 `WAITING`、审批内容快照、decision、到期策略和恢复 token。恢复后创建新的执行尝试，不能等待旧 Promise 自动复活。

### 10.2 Credentials

**主要证据：**`packages/credentials/credentials/src/index.ts`、`packages/credentials/credentials-local/` 和凭据子系统文档。

```ts
credentialRef('DEEPSEEK_API_KEY')

ctx.credentials.resolve(ref): Promise<ResolvedCredential | undefined>
ctx.credentials.describe(ref): Promise<CredentialInfo>
ctx.credentials.set(ref, value): Promise<void>
ctx.credentials.unset(ref): Promise<void>
ctx.credentials.readRecord(key)
ctx.credentials.describeRecord(key)
ctx.credentials.listRecords()
ctx.credentials.modifyRecord(key, mutate)
ctx.credentials.deleteRecord(key)
```

`resolve()` 会在 Host 返回 `{ value, source }`，即存在明文读取 API；`describe()` 不返回完整值。Remote controller 只允许 describe／set／unset，不返回完整 secret。

本地 provider 将值直接写入版本化 `.credentials.yaml` 的 refs／records，**不是加密**。POSIX 要求属主权限（通常 `chmod 600`），Windows 无等价 mode 检查；相同 UID 的 Agent 工具进程仍可能读取。

**适配策略：**

- 可复用 DSH credential reference 和既有 Provider 集成。
- 需求要求“必须加密存储”时，Workflow 自有 Credentials Center 必须增加加密适配层或外部密钥后端；OS keychain／KMS 目前是延期项，不是现成能力。
- Client 和日志只接触引用与元数据；secret 仅在受控 Host／执行边界短暂解密。
- 对运行日志、模型消息、浏览器录制、截图、HTTP header 和 artifact 做独立脱敏。

### 10.3 文件沙箱与任意代码节点

**主要证据：**`packages/sandbox/sandbox/src/index.ts`、`packages/sandbox/sandbox-policy/` 和沙箱子系统文档。

```ts
ctx.sandbox.confine(
  argv,
  policy,
  signal?,
): Promise<ConfinedArgv>
ctx.sandboxPolicy.resolve(request?): SandboxExecutionPolicy
ctx.sandboxPolicy.registerWritableRoot(
  session,
  directory,
): () => void
```

模式为 `read-only | workspace-write | danger-full-access`，仅管控文件系统效果；后端 enforcement 可为 `full | partial`。强边界场景必须拒绝 `partial`。

**JS／TS／Python Code Node 不得在主 DSH 进程执行任意代码。**仍需独立进程，以及：

- CPU、内存、进程数和墙钟超时；
- 网络默认拒绝或白名单；
- 环境变量和 secret 最小注入；
- 文件系统只读根、限定可写目录和产物配额；
- 非特权用户、系统调用安全策略；
- stdout／stderr 限制、脱敏和取消后清理。

DSH `confine()` 可作为文件策略的一层，但不能替代上述完整执行隔离。

## 11. 推荐总体适配架构

```text
DSH Host Plugin（Node）
├─ Workflow API Adapter（ctx.webServer，默认 required）
├─ Deterministic Workflow Runtime
│  ├─ 版本固定、DAG／状态机、队列与并发
│  ├─ 重试、超时、取消、WAITING、租约与恢复
│  └─ 幂等键、副作用 receipt、审计与 Artifact Store
├─ Trigger Adapter
│  ├─ Manual／Schedule／Interval／Webhook
│  └─ Cordis Event／File Watcher
├─ AI Adapter
│  ├─ Model → ctx.llm
│  ├─ Copilot → ctx.llm.stream＋工作台操作校验
│  ├─ Agent／Subagent → ctx.agents／ctx.subagents
│  └─ Skill → Agent-mediated invocation
├─ Browser Adapter
│  ├─ Sidebar 展示
│  ├─ 实验性 MCP（AI 驱动）
│  └─ 受控 Playwright sidecar／显式 CDP（确定性能力）
├─ Security Adapter
│  ├─ DSH credential refs＋加密凭据后端
│  ├─ 持久 Human Approval
│  └─ 独立代码进程与 WebAssembly 沙箱
└─ SQLite Workflow Store（独立于 Session 权威状态）

DSH Client Plugin（React，lazy-CJS bundle）
├─ Workflow Designer／版本 diff／校验结果
├─ Dashboard／批量执行入口
├─ Execution Center／取消／重试／恢复
├─ Run Inspector／节点输入输出／日志／artifact
└─ Credentials 与审批界面（不返回完整 secret）
```

### 11.1 AI 创建与修改 Workflow

1. 设计器以当前草稿为编辑目标。独立的 Copilot 页面由用户选择新建工作流或编辑已有工作流。`@` 引用提供对象标识、适用的版本和脱敏上下文，其他工作流只供参考。
2. 模型生成结构化操作、工作流定义或差异。工作台服务校验工作流结构、节点能力和引用。
3. 只读分析直接展示结果。修改提案展示画布预览、差异、执行计划和风险，附带一次性确认令牌。
4. 确认后，设计器将结果应用到草稿。独立的 Copilot 页面保存新工作流或为已选目标创建新版本。取消提案会使令牌失效。
5. 执行由用户或已启用的触发器另行启动，已开始的运行继续使用原版本。

### 11.2 Runtime 状态与副作用原则

- Run 和 Node Run 状态由项目数据库唯一裁决，不由 Agent idle、Session closer 或工具 Promise 裁决。
- 节点处理采用“获取租约 → 执行 → 记录结果／receipt → 提交状态”的明确协议。
- 外部写操作要求幂等键；不支持幂等的操作必须标记崩溃后的 `UNKNOWN`／需人工核对，而非盲目重放。
- 取消是协作式的；浏览器点击、HTTP 请求、模型请求和子进程可能已产生副作用，必须记录取消发生点。
- 重试只针对明确可重试错误，并限制次数、退避和总预算。
- 并发限制至少覆盖全局、Workflow、节点类型和外部后端四个维度。

### 11.3 与 `@deepseek-ai/dsh-tool-workflow` 的命名区分

该内置包面向“模型编写 JavaScript、扇出 subagent、返回 JSON”的前台／后台模型工具。可借鉴 `delivery: 'caller'` 的结果等待模式，但它不是本产品的可视化 DAG、节点持久化或调度 Runtime。项目文档、工具和 UI 应使用“Workflow Studio”与“model workflow tool”明确区分，避免同名误导。

## 12. 需求逐项可行性矩阵

状态含义：**原生复用**＝有直接 DSH API 但仍需业务封装；**适配层**＝需要项目实现关键能力；**实验**＝只能作为可选后端；**未验证**＝必须实机 spike。

| 需求 | 可行性 | 路径与限制 |
|---|---|---|
| Manual Trigger | 适配层 | Host API＋Runtime 入队，幂等键防重复 |
| Schedule Trigger | 适配层 | 自有 cron／时区／错过策略与持久游标 |
| Interval Trigger | 适配层 | 自有调度器，避免进程重启后重复触发 |
| Webhook Trigger | 原生路由＋适配层 | `webServer.handler`；签名、重放和 body 限制自建 |
| Event Trigger | 原生事件＋适配层 | Cordis 白名单；固定 payload、scope、分发模式 |
| File Trigger | 适配层／未验证 | 自有 watcher、去抖、游标和恢复，不能假设 DSH 已有 |
| Model Node | 原生复用 | `ctx.llm.stream`；聚合、usage、schema、重试自建 |
| Agent Node | 原生复用＋适配层 | Agent caller 生命周期；轮次预算、超时和清理自建 |
| Skill Node | 降级支持 | Agent-mediated；不是结构化函数，结果非确定 |
| AI Decision | 原生模型＋适配层 | 结构化候选、schema 校验和默认失败分支自建 |
| Copilot 创建／修改 | 模型服务＋适配层 | `@` 引用、结构化操作、差异预览、确认后应用草稿或按版本保存 |
| Browser Open／Navigate | 实验／适配层 | Sidebar 展示或 MCP；确定性执行走后端适配 |
| Browser Click／Type | 实验／适配层 | AI 可复用 MCP；确定性步骤用 sidecar／CDP |
| Browser Locator | 适配层／未验证 | 无稳定直接 API，自有等待和错误语义 |
| Browser Evaluate | 适配层 | 受控后端开放，权限与脚本隔离 |
| Browser Upload／Download | 适配层／未验证 | 路径白名单、配额、产物审计 |
| Browser Screenshot | 适配层／未验证 | Artifact Store＋脱敏 |
| Browser Recorder | 自建／未验证 | 独立 spike，无 DSH 原生录制 API |
| HTTP Node | 适配层 | 自有客户端、SSRF 防护、超时、重试和脱敏 |
| JS／TS Code Node | 自建隔离 | 独立进程，不在 DSH 主进程执行 |
| Python Code Node | 自建隔离 | 明确 Python 运行时和依赖，资源与网络限制 |
| 安全表达式 | 适配层 | 使用受限 AST／表达式解释器，禁止 `eval` |
| IF | 适配层 | 确定性条件求值与类型检查 |
| Loop | 适配层 | 最大次数、累计预算、取消与持久游标 |
| Parallel | 适配层 | 有界并发、失败聚合、分支副作用去重 |
| Subworkflow | 适配层 | 固定版本、深度限制、父子取消与结果契约 |
| Human Approval | 自建＋原生参考 | 持久 WAITING；DSH Approval Promise 不可恢复 |
| SQLite 崩溃恢复 | 自建 | Run／Node／Lease／Receipt；Session 不能替代 |
| 批量执行 | 适配层 | 有界队列、去重、限流和部分失败报告 |
| Execution Inspector | 适配层 | Client 读取 Run／Node／Artifact；Agent 对话可关联 Session |
| 版本管理 | 自建 | 不可变版本、diff、发布、回滚；Run 固定版本 |
| Credentials Center | 自建加密适配 | DSH ref 可复用；YAML＋chmod 不满足加密要求 |
| 全局日志脱敏 | 自建 | 模型、HTTP、浏览器、artifact 全链路处理 |

## 13. Phase 1 前的阻断验证清单

以下项目均未在本机执行，不能用静态源码阅读替代。

### 13.1 插件与 UI 最小闭环

- [ ] 在满足 `^24.22.3 || >=26.13.1` 的 Node 环境安装真实 `dsh@0.3.0-rc.5`。
- [ ] 从 tarball 安装同代 bundle，执行 `--dump-config`，验证 patch 顺序、整行覆盖和无深合并行为。
- [ ] 验证只有裸包名 Loader 行会发布 `/plugins` 客户端 bundle，子路径行的实际行为与文档一致。
- [ ] 复刻 lazy-CJS 构建，验证 Host／Client exports、`window.__DSH_BOOT__` 和 React 加载。
- [ ] 验证 Slots 注册、`ctx.slots.inject()`、store／observable 注入、冲突和卸载清理。
- [ ] 验证插件卸载后路由、计时器、数据库、子进程和队列均停止。

### 13.2 API、安全与模型

- [ ] 验证 webServer 默认 `required`、匿名策略、Origin／Host 检查和重复路由错误。
- [ ] 验证 POST webhook、签名、时间窗、重放拒绝、body 上限和异常响应。
- [ ] 验证动态 Provider／Model 目录、不可用模型错误和 capability 查询。
- [ ] 验证流 chunk 的实际结束顺序、usage、finish、异常与中途取消。
- [ ] 验证 JSON 输出失败、有限修复和重试成本。
- [ ] 验证 Tools guard、approval、batch 结果、`exec.signal` 和工具卸载。

### 13.3 Agent、Skill 与恢复

- [ ] 验证 Subagent `delivery: 'caller'` 的结果、structured 缺失、stopReason 和 dispose。
- [ ] 验证 Agent 最大轮次扩展、墙钟超时、取消、keepInbox 和资源清理。
- [ ] 验证 Agent-mediated Skill 的输入、正文加载、参数传递、输出契约与失败提示。
- [ ] 验证 Session flush／合成 closer 行为，仅用于对话恢复，不替代 Workflow 状态。

### 13.4 浏览器与 Recorder

- [ ] 验证实验性 Playwright MCP launch／attach、独占限制、重连失败和 Session 清理。
- [ ] 验证 Cookie／storage 在重启、重开 tab、崩溃后的真实生命周期。
- [ ] 验证截图、上传、下载、locator、evaluate 是否只能由适配后端提供，并测试其安全边界。
- [ ] 验证取消后已发送点击／导航产生副作用的记录方式。
- [ ] 单独完成 Recorder spike：内容脚本或 CDP、选择器生成、iframe／弹窗、敏感输入脱敏和脚本回放。
- [ ] 明确“不支持接管 Sidebar tab”的产品提示，不通过未公开内部对象绕过。

### 13.5 凭据、代码沙箱与崩溃语义

- [ ] 选择并验证加密凭据后端；确认任何持久层都不是明文 YAML＋文件权限的替代品。
- [ ] 验证 Remote controller 不返回完整 secret，Host 解密不进入 Client、日志和模型上下文。
- [ ] 验证日志、截图、录制与 HTTP artifact 的脱敏和访问控制。
- [ ] 对代码节点验证沙箱 `full` enforcement；遇到 `partial` 必须拒绝强隔离任务。
- [ ] 验证网络默认拒绝／白名单、CPU／内存／进程数／超时、环境变量隔离和取消清理。
- [ ] 在 HTTP、浏览器、模型、Subworkflow 等节点执行中杀死进程，重启后确认已成功副作用不重复。
- [ ] 验证租约过期、重复 worker、审批等待、调度错过、artifact 完整性和数据库迁移回滚。

## 14. 未验证项与升级风险

### 14.1 Phase 0 当时明确未做

- 未安装或启动完整 DSH；本机没有 dsh CLI。
- 未执行插件安装、bundle patch、Client 构建或 Slots 渲染。
- 未调用真实模型、Agent、Subagent、Tools、Session 或 webServer。
- 未启动 Sidebar、Playwright MCP、Stagehand、CDP 或 Recorder。
- 未验证真实凭据文件权限、Remote controller、沙箱 enforcement 或代码隔离。
- 未做并发、崩溃恢复、性能、安全渗透或端到端测试。

因此本文中的 API 是“目标版本源码已核实”，不等于“当前机器集成已通过”。

### 14.2 验收索引

真实宿主安装、侧栏、离线测试提供方、浏览器回放及 WebAssembly 隔离的验收入口见 [测试计划](TEST_PLAN.md)。当前运行条件见 [安装指南](INSTALLATION.md)。

### 14.3 版本升级风险

1. 主分支已出现 `0.4.0-rc.1`，本文不得跟随主分支推断 0.3 行为。
2. slots／tools 的 `0.0.1-rc.1` 与 `0.3.0-rc.5` 差异不是简单版本号变化，禁止在依赖树中混用。
3. `clientBundle` 预设未作为独立公共包发布，树外复刻构建是升级敏感点。
4. Slots 使用 declaration merging，跨包升级需检查 SlotMap、scope、store 和注册冲突。
5. Playwright MCP 与 Stagehand 都带实验性，工具 schema、浏览器版本和依赖必须锁定。
6. LLM 通用参数不等于 provider 全量参数，升级 adapter 后需重新验证流、usage、取消和结构化能力。
7. Session、Approval、Subagent 的进程内生命周期不能被产品包装成跨进程保证。
8. 所有新能力应先通过 Adapter capability 探测和契约测试，再开放给 Workflow 节点；禁止静默降级为不同语义。

## 15. Phase 0 最终判断

建议进入 Phase 1，但先完成一个**窄范围垂直切片**，而不是直接承诺完整需求：

1. 同代 0.3 bundle 安装与 Host／Client 最小页面；
2. 受认证 webServer CRUD＋Manual Trigger；
3. SQLite 中的 Workflow Version、Run、Node Run 和幂等 receipt；
4. 一个 Model Node 或确定性 HTTP Node，完成取消和进程重启验证；
5. 结构化 Copilot diff＋用户确认；
6. Browser、Skill、Recorder、加密凭据和代码沙箱分别做独立 spike，再决定生产支持范围。

只有上述阻断项通过后，才能把 Conditional-Go 升级为生产实施 Go。当前最重要的架构决定是：**DSH 提供集成平面和 AI 能力，Workflow Studio 自己拥有确定性执行与持久化语义。**
