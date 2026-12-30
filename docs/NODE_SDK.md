# 节点 SDK

## 注册一个节点

在源码工作区完成运行时构建后，即可从 `@dsh-workflow/core` 导入 SDK。下面的 TypeScript 示例将自定义节点加入内置注册表，用内存数据库执行一次工作流。

```ts
import { createDefaultRegistry, Storage, WorkflowEngine, type NodeExecutor } from '@dsh-workflow/core'
import { workflowDefinitionSchema } from '@dsh-workflow/shared'

const upperCase: NodeExecutor = {
  definition: {
    type: 'example-upper-case',
    name: '转为大写',
    description: '将上游文本转换为大写',
    category: 'examples',
    version: '1.0.0',
    inputs: [{ name: 'default', type: 'string', required: true }],
    outputs: [{ name: 'default', type: 'string' }],
    configSchema: { type: 'object', properties: {} },
    defaultConfig: {},
    risk: 'low',
    available: true,
  },
  async execute(context) {
    if (typeof context.input !== 'string') throw new TypeError('需要文本输入')
    context.logger.info('已转换文本', { length: context.input.length })
    return { output: context.input.toUpperCase() }
  },
}

const registry = createDefaultRegistry().register(upperCase)
const storage = new Storage(':memory:')
const engine = new WorkflowEngine(storage, registry)
try {
  const workflow = engine.saveWorkflow(workflowDefinitionSchema.parse({
    name: '转换示例',
    nodes: [
      { id: 'start', type: 'manual-trigger', name: '开始', position: { x: 0, y: 0 }, config: {} },
      { id: 'upper', type: upperCase.definition.type, name: '大写', position: { x: 260, y: 0 }, config: {} },
    ],
    edges: [{ id: 'a', source: 'start', target: 'upper' }],
  }))
  const run = await engine.runWorkflow(workflow.id, 'hello')
  console.log(run.state, run.nodes.at(-1)?.output) // SUCCESS HELLO
} finally {
  engine.dispose()
  storage.close()
}
```

注册只影响当前 `Registry` 实例。要让工作台识别扩展，需在服务端使用的注册表中注册。类型经 `normalizeNodeType` 规范化，重复类型会报错。缺少所需服务时用 `registerUnavailable(definition, reason)` 说明原因。

## 输入、输出与分支

- `NodeContext` 提供 `node`、`config`、`workflow` 和执行上下文。单一来源的 `input` 直接取上游值，多来源时为值数组。`inputs` 按上游节点 ID 索引，程序需要区分来源时用它取值。
- `context.evaluate(expression)` 计算受限表达式，`context.render(value)` 渲染模板。配置 Schema 的必填项、类型、枚举和数值范围参与静态检查。执行器仍需校验渲染后的值和业务约束。
- `execute` 返回 `Promise<NodeExecutionResult>`。应返回可持久化的 `output`。默认激活 `default` 输出，命名端口需显式返回对应分支，例如 `{ output: value, branches: ['approved'] }`。有实际模型用量时可附加 `tokens`。
- `portsCompatible` 用于设计期检查。`trigger`、`json` 等动态来源仍须通过 `matchesPortType` 对目标端口的实际值检查。收到 `PORT_VALUE_MISMATCH` 时先核对源输出与目标类型。
- Loop 的 `loop` 口直连 Map 时，当前元素包装为单元素数组。循环体接回 `next`。Join 的 `all` 模式等待各输入分支确定是否激活，`first` 模式收到首个有效输入即可继续。

## 失败、取消与幂等

节点失败时抛出异常。引擎按节点的 `retry` 配置记录尝试、延时与退避，耗尽尝试后执行 `onError` 策略。使用 `error-branch` 时要连接 `error` 出口。导入旧流程时应移除独立 Retry 节点，重新连接上下游并设置目标节点的重试策略。

每次 I/O 都要响应 `context.signal`，延时可用 `context.sleep(ms)`。在 `finally` 中释放外部资源。单次执行中可用 `runId`、`node.id` 和 `activationKey` 组合区分激活。循环和子流程还提供 `iteration`、`maxLoopIterations`、`parentRunId` 和 `depth`。

`engine.retryFrom(runId, nodeId)` 对应 `POST /api/runs/:id/retry-from`，请求体为 `{"nodeId":"upper"}`。引擎要求原执行和目标节点都失败，按原版本创建新执行，复用可用的上游与并行分支记录。跨执行防重应使用稳定的业务键，因为新执行的 `runId` 会变化。

## 适配器与安全

通过 `AdapterPorts` 注入宿主能力，保持注册表与引擎使用相同的适配器。模型、Agent、Skill 和浏览器分别实现 `generate`、`run`、`execute` 和 `execute`，接收包含 `runId`、`nodeId`、`signal`、`input` 的 `AdapterRequest`。子工作流通常由引擎关联父执行并检查深度。

- 用 `context.getCredential(id)` 读取凭据，日志通过 `context.logger` 写入，避免输出机密。HTTP 和文件节点可复用 `assertSafeUrl` 与 `resolveConfinedPath`，重定向目标也要校验。高风险节点应声明 `risk: 'high'`。
- 浏览器接收 `BrowserCommand`，同一次执行按会话和页面标识复用上下文。录制转换使用 `recordingToBrowserCommands`。脱敏填充步骤以步骤 ID 匹配回放值，持久化时绑定凭据字段。内置适配器默认禁用 `evaluate`。
- 代码适配器单独接收 `CodeExecutionRequest`，包含语言、代码、输入、超时、内存设置和取消信号。`createWasmSandbox()` 是工作台默认实现。`createNativeExecutor(cwd?)` 使用本机 Node.js 或 Python 3，具有完整用户权限。`createDockerSandbox()` 使用本地 `node:24-alpine` 或 `python:3.13-alpine` 镜像。JavaScript、TypeScript、Python 都填写函数体，从 `input` 取值并用 `return` 返回 JSON 可序列化结果。

在 `packages/core/test` 添加测试，覆盖输入类型、分支、取消、重试和敏感值处理。执行 `npm run test -w @dsh-workflow/core` 验证。涉及外部能力时另做真实适配器集成测试。
