# Copilot 结构化操作

## 选择模型或会话

- **模型直连**使用 DSH 内核的 `llm.stream`。插件管理自己的上下文、差异和确认，不读取 DSH 会话历史。优先使用 `DSH_WORKFLOW_PROVIDER` 和 `DSH_WORKFLOW_MODEL` 指定的服务和模型。未指定时优先使用已注册的宿主默认模型，再查找第一个可直调的模型。需要会话的 `acp-*` 提供方不参与直连。
- **当前会话**可在已有 DSH 会话的「工作流」标签中使用。进入「AI Copilot」或设计器的「AI 助手」，输入需求，点「填入当前会话」。仅当当前会话允许输入且没有草稿、附件或引用时才会填入。检查原生输入框后手动发送。若该会话已通过 dsh-agent-bridge 选择 Claude Code 或 Codex，请求沿用该会话的上下文和审批流程。工作台不会自动发送、代批或读取回复。全局面板与独立页面提供「复制给 DSH」。
- 草稿包含你填写的需求、可用节点类型、操作格式，以及当前工作流的节点 ID、类型与连线端口。节点参数、工作流名称、连线条件、示例输入与运行日志不会自动附加。请检查自行填写的内容和 ID 是否适合发给当前模型。
- 复制会话返回的 `{"actions":[...],"summary":"…"}`，回到原工作流点「粘贴提案」和「校验提案」。工作台只在本机编译和检查这些操作。确认前不会保存更改或触发执行。在设计器中点「应用到画布」后，可撤销这次修改，之后按普通草稿规则保存。

例如，在已有工作流上可以审阅下面的改名提案。

```json
{"summary":"修改流程名称","actions":[{"tool":"update_workflow","changes":{"name":"整理订单"}},{"tool":"validate_workflow"}]}
```

## 请求与确认

- 粘贴审阅使用 `POST /api/copilot/review`。传入 `output` 操作对象，修改时附带 `workflow`，更新已有记录需配对提供 `workflowId`、`expectedVersion`。仅接受结构化操作，不接受任意 JSON Patch 或整图替换。此接口不调用模型。

- 新建使用 `POST /api/copilot/generate`，提交 `prompt`。可额外传入 `workflow` 供生成独立子流程时参考。
- 修改使用 `POST /api/copilot/modify`，提交 `prompt`、`workflow`。要保存为已有工作流的新版本时，还需同时提供 `workflowId` 和 `expectedVersion`。服务端在生成前及实际保存时检查版本。
- 模型返回 `{"actions":[...],"summary":"摘要"}`，其中摘要可省略。每次允许 1 至 100 个操作。接口也兼容完整工作流定义，修改接口兼容已有 JSON Patch 格式。不同格式不能与 actions 混用。
- 工作台检查最终图中的节点类型、配置、端口、数据类型、连通性、循环、依赖和可用能力。未知操作、非法字段、缺失引用或未通过校验的候选不会获得确认令牌。
- 预览包含 `definition`、`tools`、`diff`、`plan`、`risks` 和 `summary`。只读请求返回 `readOnly: true`，没有确认令牌。写入提案额外包含 `confirmToken` 和 `expiresAt`。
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
