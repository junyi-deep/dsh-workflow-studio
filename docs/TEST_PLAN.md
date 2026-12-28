# DSH Workflow Studio 验收测试计划

## 测试原则

- 所有执行结果必须来自 Runtime 与 SQLite 记录，不接受前端预置状态。
- DSH Model、Agent、Skill、Slots 与内部 Browser 集成测试必须在安装了对应版本的 DSH 宿主中运行；宿主不可用时记为“未验证”，不得记为通过。
- 独立 Playwright Chromium 的录制与回放可以单独验收，但必须与 DSH 内部浏览器能力区分记录。
- 每个测试记录输入、工作流版本、运行 ID、节点状态、日志和实际结果。
- 失败恢复与重启恢复测试需要第二次启动新的 Runtime 进程。

## 端到端测试

| ID | 场景 | 操作 | 通过条件 |
| --- | --- | --- | --- |
| E2E-01 | 基础流程 | Manual → HTTP → IF → End | HTTP 真实响应进入 IF；分支正确；节点 I/O 与状态完整持久化 |
| E2E-02 | 循环 | Manual → 10 条数据 → Loop → Map → Merge | 恰好处理 10 项；顺序与汇总正确；达到上限时失败而非死循环 |
| E2E-03 | AI 工作流 | 自然语言生成 → Diff → 确认 → 执行 | DSH 返回结构化定义；校验与 Diff 可见；未确认不修改；确认后真实运行 |
| E2E-04 | 模型节点 | 选择 DSH 模型并传入变量 | 模型列表来自宿主；Prompt 变量替换正确；结构化输出通过 Schema 校验 |
| E2E-05 | Skill 节点 | 选择已安装 Skill 并传参 | Skill 列表来自宿主；返回真实结果；异常进入错误处理 |
| E2E-06 | 浏览器录制 | 独立 Playwright Chromium 录制并回放 | 生成步骤与脚本；敏感字段脱敏；回放产物真实；Session 不串用；不得据此宣称 DSH 内部浏览器通过 |
| E2E-07 | 子工作流 | 主流程映射输入并调用子流程 | 独立运行记录；输出映射正确；嵌套深度受限 |
| E2E-08 | 批量执行 | 同一工作流运行 20 组输入，并发数 4 | 20 条独立记录；同时活跃数不超过 4；输入隔离；无资源耗尽 |
| E2E-09 | 失败恢复 | 节点持续失败并配置重试与错误分支 | 达到重试上限后进入错误分支；每次尝试和耗时可查 |
| E2E-10 | 重启恢复 | Delay/Wait 中停止进程并重启 | 成功节点不重复；待执行节点恢复；幂等键阻止重复副作用 |
| E2E-11 | 失败节点续跑 | 让 Browser 节点失败后恢复目标服务，再从该节点续跑 | 固定原工作流版本并创建新 Run；上游不重复执行；失败节点与下游成功；旧 Run 不变 |
| E2E-12 | 端口类型 | 尝试连接 File Read `string` 到 Map `array`，并测试动态端口实际值 | 明确不兼容连线被设计器拒绝；运行时错误值以 `PORT_VALUE_MISMATCH` 失败 |
| E2E-13 | AI 解释与诊断 | 调用工作流解释和带 Run／日志证据的执行诊断 | 使用真实模型适配器；解释与建议通过结构校验；无模型时明确 503，不生成伪诊断 |

## 安全测试

- SSRF：拒绝 loopback、link-local、私网、非 HTTP(S) 协议与 DNS 重绑定绕行，除非显式加入允许列表。
- 路径穿越：文件与 SQLite 节点拒绝越出授权根目录。
- 代码隔离：验证超时、内存上限、环境变量隔离、文件与网络权限。
- 凭证：数据库无明文；日志、API 列表与导出文件不出现 secret。
- 导入：外部工作流只作为不可信草稿导入，高风险节点需人工确认。
- API：非 loopback、错误 Origin、缺失 CSRF header、超大 body 均被拒绝。
- 截图：未认证请求 401；跨 Run／跨节点 404；目录穿越与 symlink 越界 403；伪造图片 415；非法 UUID 400；正常 PNG／JPEG／WebP 在 20 MB 内才可读取。
- 在 Windows Tauri 模拟标题栏高 44px、通用间距为 0 的窗口，及 Electron 40px 窗口中验证展开、还原和直接关闭。还原保留同一个工作台，原生全屏无额外空白。
- 会话提案应匹配当前用户发出的请求，忽略其他会话、工具、推理、流式片段和中止的回复。切回工作流后恢复预览。取消不保存，确认后可撤销。
- Copilot 确认：提案必须经 `/copilot/apply` 消费一次性 `confirmToken`；令牌不能复用，未确认不得直接保存。

## 前端验收

- 1440px 浅色与深色、768px、375px；页面无横向溢出。
- Designer 主路径：新建、拖节点、连线、配置、保存、运行、查看 Inspector；不兼容端口连线被拒绝，加载已有画布不误报未保存。
- Inspector：真实截图成功解码；失败堆栈和配置可展开；从失败节点续跑后上游输出复用、新 Run 成功；AI 诊断不可用时有明确反馈。
- Recorder 主路径：启动真实 Chromium、采集步骤、停止、生成脚本、编辑、插入工作流并回放；生成脚本不重复首次导航。
- Copilot：生成、解释、诊断、Diff、取消、确认、撤销；一次性确认令牌生效；无 DSH 时显示不可用。
- 所有按钮、菜单、对话框、下拉、批量操作均有真实反馈；键盘可完成操作。
- 浏览器控制台零未处理错误，资源零 404。

## 结果记录

实际结果写入 `DEVELOPMENT_PROGRESS.md` 与最终测试报告。未运行、环境缺失和失败必须分别标记，不混用“完成”。

## 自动化入口

运行前执行 `npm ci` 和 `npx playwright install chromium`。以下脚本在仓库根目录运行。浏览器回归默认使用独立数据库和随机端口。不要把验收脚本指向真实业务工作区。

| 验收内容 | 命令 |
| --- | --- |
| 构建、类型、静态检查、运行时、UI、打包安装 | `DSH_TEST_LIVE_BROWSER=1 npm run verify` |
| 本机 CDP 录制、四段脚本串联、审批、故障和续跑 | `npm run test:pipeline` |
| 五个示例，包括外网请求 | `npm run test:examples` |
| 三种语言的 Docker 隔离 | `npm run test:sandbox` |
| 仓库地址到真实侧栏 | `node scripts/verify-distribution.mjs` |
| 本地包到真实侧栏 | `node scripts/verify-distribution.mjs "$PWD/artifacts/dsh-workflow-studio-0.1.7.tgz"` |
| Windows 标题栏、会话事件与权限 | `npm run test:slots` |
| 宿主资源与离线模型 | `npm run test:host` |

真实宿主脚本需要已安装的 DSH CLI、Git 和 pnpm。设 `DSH_TEST_CLI` 为 CLI 可执行文件的绝对路径。模型脚本还需 `DSH_TEST_LLM_MODULE` 指向该宿主安装中 `@deepseek-ai/dsh-llm/lib/index.js` 的绝对路径。脚本在独立配置内加载测试提供方，测试目录随用例清理。离线输出只验证接入逻辑，商业模型质量应由接入方在获准使用的环境中独立评估。
