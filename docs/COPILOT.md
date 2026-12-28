# Copilot 引用与预览

## 先选择编辑目标

在设计器中打开「AI 助手」，编辑目标始终是当前草稿。要新建工作流或修改已保存的版本，从侧栏打开「AI Copilot」，在页面顶部选择「新建工作流」或指定工作流。用 `@` 引用其他工作流时，助手可以参考它们的配置和连接方式，编辑目标保持不变。若要修改被引用的工作流，在独立的 Copilot 页面点引用旁的「设为目标」。切换时会保留输入框内容，并清空之前的聊天记录。

## 用 `@` 引用上下文

在输入框键入 `@` 或点击 `@` 按钮，输入关键词过滤结果。按 ↑ / ↓ 选择，按 Enter 确认，或直接点击一条结果。按 Esc 可关闭列表。遇到同名节点时，请核对来源工作流。

| 引用对象 | 何时使用 |
| --- | --- |
| 当前草稿中的节点 | 分析尚未保存的配置，或指定要调整的节点。 |
| 工作流库中的工作流 | 参考已保存的完整流程定义，例如审批前后的分支走向。 |
| 工作流库中的节点 | 对比节点配置、相邻节点、连线和输入输出端口。 |
| 节点类型 | 了解某类节点的配置、输入输出端口和风险，或指定新增节点的类型。 |

输入框上方的引用会保留到下一轮对话。点引用旁的 × 可移除。开启「仅分析」可确保助手只回答问题。要生成修改提案，请先关闭「仅分析」。

![设计器内通过 @ 引用当前画布、工作流与节点](images/copilot-mentions.png)

每次请求最多引用 8 项。发送时，助手会收到对象标识和脱敏上下文。已保存的工作流及其节点还会标明工作流版本。若版本已更新，移除旧引用并重新选择。若引用内容过长，可改为只引用需要比较的节点。发送前请检查引用范围，避免在需求、节点名称或普通文本字段中填写密钥和不宜发给模型的业务数据。

## 试一次只读分析和修改

1. 在设计器打开[筛选与映射示例](../examples/02-filter-map.json)，选择「AI 助手」。输入 `@High`，从当前草稿中选中 `High priority`，再输入「只解释这个节点会保留哪些优先级，列出示例中保留的标题」。也可以点「解释流程」获取整张图的只读分析。只读结果无需确认。
2. 再次引用该节点，请助手「把条件改为优先级至少为 3，保持下游的标题映射不变」。发送后，在提案预览中检查条件是否由 `item.priority > 3` 改为 `item.priority >= 3`，核对连线、执行计划和风险。
3. 点「应用到画布」将提案作为一次可撤销的草稿修改，或点「取消提案」保留原状。若预览期间画布有变化，请基于最新内容重新生成。
4. 在独立的 Copilot 页面，点「确认应用」会保存新工作流或为已选工作流创建新版本，自动触发保持停用。两种入口都不会因确认而启动执行。

## 模型和运行条件

Copilot 通过 DSH 内核的 `llm.stream` 调用模型，工作台自行管理上下文、预览与确认，无需读取 DSH 会话历史。可通过 `DSH_WORKFLOW_PROVIDER` 和 `DSH_WORKFLOW_MODEL` 指定服务和模型。未指定时优先使用已注册的宿主默认模型，再查找第一个可直接调用的模型。需要绑定会话的 `acp-*` 提供方不参与选择。

运行 Agent 或 Skill 节点时，宿主仍按父会话解析可用资源。若有多个活动主会话，请在节点配置中明确选择父会话。详见[模型配置](INSTALLATION.md#配置-ai-助手和节点)。

## 请求与确认

- 新建使用 `POST /api/copilot/generate`，提交 `prompt`。可额外传入 `workflow` 供生成独立子流程时参考。
- 修改使用 `POST /api/copilot/modify`，提交 `prompt`、`workflow`。要保存为已有工作流的新版本时，还需同时提供 `workflowId` 和 `expectedVersion`。服务端在生成前及实际保存时检查版本。
- 新建和修改接口都接受 `analysisOnly: true`。此时只接受文字答复，返回 `readOnly: true` 和 `summary`，不会产生可应用的提案。
- 只读解释使用 `POST /api/copilot/explain`，提交 `workflow`，可附带 `prompt`。执行诊断使用 `POST /api/copilot/debug`，提交 `runId`，可选 `nodeId`。执行诊断依据该次运行使用的工作流版本和日志生成建议。
- 新建、修改和只读解释均接受 `references` 数组。当前节点使用 `{"kind":"node","nodeId":"filter"}`，节点类型使用 `{"kind":"type","nodeType":"filter"}`。引用库中的工作流时传 `kind: "workflow"`、`workflowId` 和 `version`，引用其中的节点则使用 `kind: "node"` 并添加 `nodeId`。服务端按标识解析引用并复核版本。引用中的 `workflowId` 只标明来源，写入目标由请求顶层字段决定。
- 模型可用 `{"answer":"答复"}` 回答问题或请求澄清。操作提案使用 `{"actions":[...],"summary":"摘要"}`，其中摘要可省略。每次允许 1 至 100 个操作。接口也兼容完整工作流定义，修改接口兼容已有 JSON Patch 格式。不同格式不能与 actions 混用。
- 工作台检查最终图中的节点类型、配置、端口、数据类型、连通性、循环、依赖和可用能力。未知操作、非法字段、缺失引用或未通过校验的候选不会获得确认令牌。
- 结构化操作预览包含 `definition`、`tools`、`diff`、`plan`、`risks` 和可选的 `summary`。只读操作返回 `readOnly: true`，没有确认令牌。写入提案额外包含 `confirmToken` 和 `expiresAt`。
- 审阅后向 `POST /api/copilot/apply` 提交 `confirmToken`。未指定目标时将创建独立工作流。传入 `draftOnly: true` 只返回画布草稿。保存后的自动触发仍需另行启用。
- 放弃时向 `POST /api/copilot/cancel` 提交同一令牌。令牌默认五分钟失效，随服务重启失效。成功确认一次后不能再次使用。保存冲突可在有效期内恢复成草稿。

## 操作范围

每个操作是一个对象，使用 `tool` 指定操作名，其余字段直接放在该对象上。

| tool | 参数 | 处理方式 |
| --- | --- | --- |
| create_workflow | definition | 仅限生成请求首项。以完整定义或后续会补齐的空图开始。 |
| update_workflow | changes | 修改 name、description、category、tags、favorite 中的一个或多个字段。 |
| add_node | node | 添加具有唯一 ID、类型、名称和坐标的节点。 |
| delete_node | nodeId | 删除指定节点及与它相连的所有边。 |
| connect_nodes | edge | 连接已有节点，保留 sourceHandle、targetHandle 和 condition。 |
| configure_node | nodeId、config | 仅合并指定节点配置的第一层字段，嵌套值整体替换。 |
| validate_workflow | 无 | 校验最终候选，返回执行计划和风险。 |
| explain_workflow | explanation | 展示模型对最终候选的文字说明，附上服务端生成的执行计划。 |
| optimize_workflow | settings | 调整 maxConcurrency、maxExecutionMs、maxLoopIterations 中的一个或多个限制。性能收益须另行实测。 |
| generate_subworkflow | definition | 仅限生成请求首项。生成有且只有一个手动入口的独立流程。不会修改来源流程，也不会自动接线。 |

校验和解释可同时出现，必须排在所有写入操作之后。需要调用新子流程时，先确认新建，再通过设计器或另一份提案将其 ID 填入父流程的子流程节点。

## 模型输出示例

以下示例对已有的 `summary` 模板节点调整配置，再限制并发并校验。它是模型返回的数据。页面用户只需输入自然语言需求。

```json
{
  "actions": [
    { "tool": "configure_node", "nodeId": "summary", "config": { "template": "{{input.name}}" } },
    { "tool": "optimize_workflow", "settings": { "maxConcurrency": 2 } },
    { "tool": "validate_workflow" },
    { "tool": "explain_workflow", "explanation": "摘要读取输入名称，同时最多执行两个节点。" }
  ]
}
```

## 验证边界

运行 `npm test -w @dsh-workflow/server` 可验证十种操作的独立回归场景、非法操作拒绝、版本冲突、只读预览和确认行为。测试使用可控的模型输出和真实的工作台校验及存储。实际模型的理解质量和返回格式仍取决于配置的提供方。
