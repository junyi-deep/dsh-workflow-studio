# DSH Workflow Studio 验收测试计划

## 测试原则

- 所有执行结果必须来自 Runtime 与 SQLite 记录，不接受前端预置状态。
- DSH Model、Agent、Skill、Slots 与内部 Browser 集成测试必须在安装了对应版本的 DSH 宿主中运行；宿主不可用时记为“未验证”，不得记为通过。
- 独立 Playwright Chromium 的录制与回放可以单独验收，但必须与 DSH 内部浏览器能力区分记录。
- 每个测试记录输入、工作流版本、运行 ID、节点状态、日志和实际结果。
- 失败恢复与重启恢复测试需要第二次启动新的 Runtime 进程。

## 宿主兼容与升级

准备两套可执行的 DSH CLI，本次基线为 `0.3.0-rc.5` 和 `0.4.0-rc.1`。用 `CLI03` 和 `CLI04` 分别指定绝对路径。CLI 必须尊重传入的 `DSH_HOME`，不使用指向个人配置的启动器。先构建并安装 Playwright Chromium，再运行以下命令。

```bash
npm run test:package
archive="$PWD/artifacts/dsh-workflow-studio-0.4.0.tgz"
DSH_TEST_CLI="$CLI03" node scripts/verify-distribution.mjs "$archive"
DSH_TEST_CLI="$CLI04" node scripts/verify-distribution.mjs "$archive"
npm run test:upgrade -- "$CLI03" "$CLI04" "$archive"
```

前两次安装分别使用全新临时目录，检查插件注册、侧栏、主题同步、保存和执行工作流。升级测试在独立的临时 `DSH_HOME` 下只安装一次插件，先用 0.3 创建仓库用例、设置默认工作区、安装项目级 Skill 并执行，再用 0.4 打开相同数据，逐项核对项目路径、会话 ID、历史结果、工作流版本和 Skill 命令，并重跑订单、卸载及重装 Skill。测试结束后清理临时目录。Windows 标题栏由浏览器模拟，桌面应用原生窗口另行验收。

## 节点联测

先运行 `npm run build`。以下验证独立于用户的工作流库和生产账号。

| 入口 | 节点 | 核查内容 |
| --- | --- | --- |
| `node scripts/verify-node-matrix.mjs` | 通用节点 28 种 | 双仓调拨、CSV、库存循环、并行汇合、异常恢复、实际 HTTP、文件、SQLite、审批、知识库和子流程。生成的可导入示例位于 `.verification/020/matrix/`。 |
| `node scripts/verify-browser-node-matrix.mjs` | 浏览器 19 种 | 本机 Chromium 双页面、表单、文件、凭据、截图、会话隔离和禁止操作。页面脚本只在隔离测试中显式开启。 |
| `node scripts/verify-trigger-matrix.mjs` | 其他触发器 5 种 | 实际 POST、重复请求、事件、文件写入、间隔与 Cron，等待跨分钟触发。 |
| `node scripts/verify-fields-live.mjs` | 脚本 3 种，模型及 AI 判断 2 种 | 可选。需要已登录的 Claude Code 和 dsh-agent-bridge。发送合成订单并消耗真实模型额度。 |
| DSH 实机验收 | Agent、Skill 共 2 种 | 从手动触发串联装箱计算、调用当前会话可见技能、核对技能独有的随机校验码。需可用的宿主父会话和模型。 |

`npm run test:matrix` 执行前三项及本地仓库演练服务的测试。真实模型调用不在公开 CI 中运行。浏览器交互回归使用 `npm run test:ui`，涵盖画布接线、运行面板、重试、审批、凭据、录制、计划、主题和窄屏交互。

## 端到端测试

| ID | 场景 | 操作 | 通过条件 |
| --- | --- | --- | --- |
| E2E-01 | 基础流程 | Manual → HTTP → IF → End | HTTP 真实响应进入 IF；分支正确；节点 I/O 与状态完整持久化 |
| E2E-02 | 循环 | Manual → 10 条数据 → Loop → Map → Merge | 恰好处理 10 项；顺序与汇总正确；达到上限时失败而非死循环 |
| E2E-03 | AI 工作流 | 自然语言生成 → 预览 → 确认 → 手动运行 | DSH 返回结构化定义，校验与差异可见。确认前不修改，确认后不自动执行，手动运行可查真实记录 |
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
| E2E-14 | 原生会话跨工作流引用 | 在草稿中修改筛选条件，用「引用」选择当前节点和另一已保存工作流中的同名节点，先比较再请求修改 | 可区分来源、节点标识和工作流版本。只读分析与取消均不写入，应用后只改当前草稿且可撤销 |
| E2E-15 | 原生会话编辑目标 | 用旧链接打开 A 的设计器，引用工作流 B | 确认会话绑定到 A。隔离试跑不写入工作流库。应用后只更新 A 的画布，B 保持不变 |
| E2E-16 | Skill 跨工作台迁移 | 在 A 导出含浏览器脚本的工作流，解压、离线预览并导入 B，核对后在 B 手动运行 | 新工作流初始停用，执行次数为 0。节点引用 B 的脚本 ID 和版本，真实 Chromium 完成操作并返回预期结果。A 的内容保持不变 |
| E2E-17 | 单独分享录制 | 从录制页导出第 3 步含敏感输入的录制。先导入脚本库，再设置 `DSH_STEP_3` 并单独运行 Playwright 脚本 | 导入只新建录制。单独脚本打开独立 Chromium，按顺序执行测试站点操作，完成后浏览器保留 |

### Skill 迁移专项检查

- 用同一个脚本的两个版本测试固定引用。工作流重复引用旧版本并调用同一子工作流两次，导出后检查 `references/manifest.json` 中每项只出现一次。导入后核对脚本内容、子工作流引用和 `scripts/code-*` 对应的代码节点源码。
- 在测试凭据、HTTP 请求头、录制输入、示例数据和 CDP 地址中分别放入可识别的测试值。解压后检查所有文件，不应出现这些值、来源凭据 ID、执行记录或截图。用包含换行和路径分隔符的名称导出，文件路径须留在同一个 Skill 目录。
- 依次测试缺少映射、目标凭据字段不符、版本已更新、脚本版本丢失、子工作流互相引用和 65 个不同脚本。检查错误提示及目标库内容，确认未意外写入。验证无 `--api` 时不联网，非回环 HTTP 地址或重定向不能接收导入令牌。

## 安全测试

- SSRF：拒绝 loopback、link-local、私网、非 HTTP(S) 协议与 DNS 重绑定绕行，除非显式加入允许列表。
- 路径穿越：文件与 SQLite 节点拒绝越出授权根目录。
- 代码隔离：验证超时、内存上限、环境变量隔离、文件与网络权限。
- 凭证：数据库无明文；日志、API 列表与导出文件不出现 secret。
- 导入：外部工作流只作为不可信草稿导入，高风险节点需人工确认。
- API：非 loopback、错误 Origin、缺失 CSRF header、超大 body 均被拒绝。
- 截图：未认证请求 401；跨 Run／跨节点 404；目录穿越与 symlink 越界 403；伪造图片 415；非法 UUID 400；正常 PNG／JPEG／WebP 在 20 MB 内才可读取。
- 在 Windows Tauri 模拟标题栏高 44px、通用间距为 0 的窗口，及 Electron 40px 窗口中验证展开、还原和直接关闭。还原保留同一个工作台，原生全屏无额外空白。
- 验证客户端注册 `main`、`sidebar.panellist` 和 `workflow-studio.conversation`。设计器通过 DSH 原生会话请求编排，离开页面时移除会话浮层。另测 Agent 和 Skill 节点按父会话解析资源的能力。
- 检查模型收到的 `@` 引用上下文。引用的工作流及其节点需带有正确的来源与版本，敏感配置应脱敏，不能因引用其他工作流而改变写入目标。测试超过 8 项、内容过长、节点不存在和引用版本已变更的情况。只读分析请求遇到写操作时应拒绝生成提案。
- 提案必须经 `/api/copilot/apply` 消费一次性 `confirmToken`。令牌不能复用，取消和过期的令牌不能保存。只读分析不返回令牌。目标版本冲突时不得覆盖已有修改。

## 前端验收

- 1440px 浅色与深色、768px、375px；页面无横向溢出。
- Designer 主路径：新建、拖节点、连线、配置、保存、运行、查看 Inspector；不兼容端口连线被拒绝，加载已有画布不误报未保存。
- Inspector：真实截图成功解码；失败堆栈和配置可展开；从失败节点续跑后上游输出复用、新 Run 成功；AI 诊断不可用时有明确反馈。
- Recorder 主路径：启动真实 Chromium、采集步骤、停止、生成脚本、编辑、插入工作流并回放；生成脚本不重复首次导航。
- 分别从工作流库、设计器和录制页点「导出 Skill」。核对弹窗中的名称、版本或步骤数，以及 ZIP 中的 `SKILL.md`、`scripts/` 和 `references/`。检验取消后焦点回到入口、悬停与键盘聚焦时出现操作提示、窄屏可完成下载。
- 在设计器检查 `@` 引用、键盘过滤、旧链接及引用目录 404 回退。验证错误示例输入时试跑失败、修复一次并重试。
- 在录制助手中检查独立网页和录制中的页面。故意提供失效定位器，验证修复、拒绝任意网页脚本、确认前零点击、应用、撤销、回放和保存。
- 对绑定、目录和计划运行 `scripts/verify-workspace-ui.mjs`、`scripts/verify-folders-ui.mjs` 和 `scripts/verify-schedules-ui.mjs`。
- 检查原生会话的生成、解释、差异预览、取消、确认与撤销。预览期间若画布发生变化，旧提案不得覆盖新内容。独立模式应提示从 DSH 打开工作台。
- 所有按钮、菜单、对话框、下拉、批量操作均有真实反馈；键盘可完成操作。
- 浏览器控制台零未处理错误，资源零 404。

## 结果记录

实际结果写入 `DEVELOPMENT_PROGRESS.md` 与最终测试报告。未运行、环境缺失和失败必须分别标记，不混用“完成”。

## 自动化入口

运行前执行 `npm ci` 和 `npx playwright install chromium`。以下脚本在仓库根目录运行。浏览器回归默认使用独立数据库和随机端口。不要把验收脚本指向真实业务工作区。

单独运行 Skill 专项前，先执行 `npm run build:runtime`。如需手动核对迁移过程，按[用户手册](USER_GUIDE.md#用-skill-分享工作流和录制)操作。

| 验收内容 | 命令 |
| --- | --- |
| 构建、类型、静态检查、运行时、UI、打包安装 | `DSH_TEST_LIVE_BROWSER=1 npm run verify` |
| 本机 CDP 录制、四段脚本串联、审批、故障和续跑 | `npm run test:pipeline` |
| Skill 压缩包、敏感信息处理、凭据重绑定和导入失败分支 | `npm run test -w @dsh-workflow/server -- skill-export` |
| Skill 三个导出入口、下载、取消和窄屏交互 | `node scripts/verify-skill-ui.mjs` |
| Skill 跨实例导出、导入和真实浏览器运行 | `npm run test:skill` |
| 本地安装、冲突、升级、重启、撤销和访问控制 | `node --test tests/managed-skills.test.mjs` |
| 管理入口、键盘提示、跨类型批量操作、子流程版本和移动布局 | `node scripts/verify-managed-ui.mjs` |
| 隔离安装与发现、执行和分组卸载，需本机 Claude Code、Codex CLI 和 Playwright Chromium | `node scripts/verify-managed-clients.mjs`。通过 `DWS_DSH_NODE_MODULES` 指定含 DSH 依赖的目录可核对宿主扫描结果，缺失时仅核对 DSH 文件。此项不向模型发送消息。 |
| 六个示例，包括外网请求 | `npm run test:examples` |
| 三种语言的 WebAssembly 隔离 | `npm test` |
| 仓库地址到真实侧栏 | `node scripts/verify-distribution.mjs` |
| 本地包到真实侧栏 | `node scripts/verify-distribution.mjs "$PWD/artifacts/dsh-workflow-studio-0.4.0.tgz"` |
| 侧栏和面板注册、Windows 模拟标题栏与还原 | `npm run test:slots` |
| 宿主资源与离线模型 | `npm run test:host` |
| 真实 Claude Code 出库验证 | `node scripts/verify-autonomous-live.mjs --inspect` |

### DSH 原生会话录制

本机回归先执行 `npm run build && npm run package`。在隔离的 DSH 0.4 宿主中，`npm run test:host` 检查原生会话、模型与权限切换、工具调用和纯文字回复提示。提供 `DSH_TEST_KNOWLEDGE` 指向知识库插件安装包时，还会创建空测试库，检查会话选中、保存和移除。

`npm run test:session-live` 需要已配置 Kimi Coding 的本机 DSH，**会实际计费**。默认 CI 不执行。设置 `DSH_TEST_CLI` 指向尊重 `DSH_HOME` 的 0.4 版 DSH CLI，勿使用强制切换到个人配置目录的启动脚本。脚本会在安装插件前检查临时配置的位置。

默认采用 macOS Apple Silicon 上 DSH Tauri 的 Electron 运行时和浏览器管理模块，可通过 `DSH_TEST_ELECTRON` 和 `DSH_TEST_GUESTS` 指定其他安装位置。设置 `DSH_TEST_TAURI_MODULES` 指向桌面安装包中的 `resources/node_modules`，可在独立的 `tauri` 配置中加载随附的界面和模型组件。测试使用临时宿主、独立桌面窗口、真实网页分区和测试消息通道，通过 DSH 凭据插件使用已配置的模型。不会操作日常会话。

| 测试命令 | 核对结果 |
| --- | --- |
| `DSH_TEST_KIMI=1 npm run test:session-live -- github` | 对真实 GitHub Trending 周榜按顺序比对前 10 个仓库，检查保存、回放和画布执行。 |
| `DSH_TEST_KIMI=1 npm run test:session-live -- github-ui` | 从 K3.2 Flash 切到 K3.1 Pro，核对两种访问模式。要求通过页面菜单切换周榜，检查实际生成的点击步骤。 |
| `DSH_TEST_KIMI=1 npm run test:session-live -- form` | 用受控页面测试填写、勾选、选择、按钮改名、延迟响应和标签丢失。三次库存分别应为 87、41、63，使用随机校验码排除旧结果。 |
| `DSH_TEST_KIMI=1 npm run test:session-live -- recovery` | 先打开返回 404 的旧地址，再换用有效地址。取消第一次提交，下一轮允许一次。验证失败地址不进入脚本，取消时计数为 0，后续录制、回放和画布运行各执行一次。 |

截图保存在忽略提交的 `.verification/session-live/<用例名>/`。每次成功后，`verification.json` 记录安装包摘要、操作步骤和比对结果。网页和模型可能改变，检查失败应保留日志和失败截图，不以固定回复替代实测。

### 本机 Claude Code 自主执行

通过真实 dsh-agent-bridge 在 DSH Web 中运行，使用已登录的独立测试配置。经纬仓配服务监听本机 31879 端口，DSH Web 监听本机 31878 端口。可用 `DSH_TEST_STORAGE_STATE` 指向私有的 Playwright 登录状态文件。请勿提交或分享此文件。

先按 [录制助手指南](COPILOT.md#用一句话完成浏览器任务)手动完成一个有易碎品复核差异的批次，或显式使用 `--start` 发送新任务。后者会调用实际模型并消耗模型额度。脚本会打开独立测试页，验证初次失败的原因、修复版本、节点结果、脚本引用及仓库回执的库存和备注。用 `--inspect` 只核对上一次任务。加 `--repeat` 会运行保存的工作流，并校验新批次的回执号及模型请求次数。退出检查后，宿主、仓库服务及业务数据均保留。

真实宿主脚本需要已安装的 DSH CLI、Git 和 pnpm。设 `DSH_TEST_CLI` 为 CLI 可执行文件的绝对路径。模型脚本还需 `DSH_TEST_LLM_MODULE` 指向该宿主安装中 `@deepseek-ai/dsh-llm/lib/index.js` 的绝对路径。脚本在独立配置内加载测试提供方，测试目录随用例清理。离线输出只验证接入逻辑，商业模型质量应由接入方在获准使用的环境中独立评估。

## 画布、变量与实机复核

- 用 `node scripts/verify-node-data.mjs` 验证键盘提示、环境变量、嵌套输入、自由对象路径、写入与本次覆盖、非空检查以及 375px 宽度。用 `node scripts/verify-selection-ui.mjs` 验证两种画布的选区、快捷键、连线重映射和换行。
- 用 `node scripts/verify-visual-polish.mjs` 验证目录目标、不可用节点引导、孤立节点以及窄屏。用 `node scripts/verify-recording-parameters.mjs` 验证登录、跨脚本提取、敏感字段及可分享脚本。
- `node scripts/verify-model-picker.mjs` 读取本机桥接插件目录，检查模型选择与重载。可设置 `DSH_BRIDGE_ROOT` 指定插件目录。
- `node scripts/verify-fields-live.mjs` 只按需运行，会使用真实模型额度。需要dsh-agent-bridge 及可用的 Claude Code。验证随机订单号、JavaScript 汇总、Python 计价、TypeScript 运费与模型 JSON 回执。预期数量 9、金额 117、复核通过。生成的工作流保留在 `.verification/fields/live-*.json`。
