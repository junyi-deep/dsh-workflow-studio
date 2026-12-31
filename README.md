# DSH Workflow Studio

在 DeepSeek Harness 中设计、运行和排查自动化工作流。设计器、执行中心和浏览器录制也可以在本机独立使用。

![真实工作流设计器，示例使用并行分支、模板和汇合节点](docs/images/designer.png)

## 安装到 DSH

[下载正式版本与 SHA-256 校验文件](https://github.com/junyi-deep/dsh-workflow-studio/releases/latest) · [安装指定版本](docs/INSTALLATION.md#安装指定版本)

插件支持 DSH 核心 `0.3.*` 和 `0.4.*`，包含两个系列的预发布版。首次升级到 0.4 前，请先[备份宿主和工作流数据](docs/INSTALLATION.md#从-dsh-03-升级到-04)。DSH Tauri 的桌面应用版本号与内置核心版本号相互独立。可通过桌面应用提供的 `dsh --version` 查询核心版本。

在 DSH Tauri 或 DSH Web 打开「插件 → 添加插件」，粘贴下面的完整仓库地址，点击「安装」。

```text
https://github.com/junyi-deep/dsh-workflow-studio
```

看到「已安装」后点击「立即启用」，然后打开左侧栏的 **Workflow Studio**。如果已关闭安装窗口，可在「已安装插件」中打开 `dsh-workflow-studio` 的开关。工作台使用 DSH 全局面板，点「展开工作台」可临时使用整个窗口。「还原」会保留当前画布和运行结果。

工作台跟随 DSH 的配色和字体。双击画布快速添加节点，拖线到空白处可续接下一步，双击连线可插入节点。底部工具栏提供自动布局、小地图和流光开关。

工作流创建时会自动绑定 DSH 原生会话。在设计器打开「DSH 会话」，点「AI 编排」加入画布，或引用选中的节点。在原生输入框描述需求并发送，检查预览和试跑结果后再应用。详见 [DSH 会话与编排预览](docs/COPILOT.md)。

工作流库支持多级目录、批量移动、导入与导出。工作流包包含依赖的子工作流和固定版本的录制。可在[设置中指定默认工作区](docs/USER_GUIDE.md#选择工作区和绑定会话)，或为单条工作流指定工作区、绑定主会话。计划与定时触发器可用时间选择器或五段 Cron 配置。

使用命令行安装到 DSH Tauri 时，选择桌面应用实际使用的配置。下例使用 `desktop`，使用旧版 `tauri` 配置时请替换名称。

```bash
dsh plugin --profile desktop add https://github.com/junyi-deep/dsh-workflow-studio
```

独立 Web 实例使用以下命令。图形界面和命令行均已在 DSH Web `0.3.0-rc.5` 和 `0.4.0-rc.1` 验收。

```bash
dsh plugin --profile web add https://github.com/junyi-deep/dsh-workflow-studio
dsh plugin --profile web list
dsh --profile web
```

如果用命令行安装时宿主已运行，请重启 Web 配置。仓库已包含 `plugin/index.js` 和 `plugin/ui`，安装时无需克隆源码或自行构建。安装前可查看[宿主版本、浏览器和密钥配置](docs/INSTALLATION.md)。

## 第一次运行

1. 下载[数组筛选示例](examples/02-filter-map.json)，在工作流库点「导入」。确认画布上的筛选条件和映射表达式。
2. 点「保存」和「运行」，用示例数组开始执行。保存本身不会启动自动触发。
3. 运行情况会出现在画布下方。向上拖动分隔线可放大面板，单击节点只查看该节点的输入、输出和日志，点空白恢复全流程。双击节点可编辑设置。
4. 普通节点只能连接一个下游。需要分流时插入「条件判断」或「多路分支」，需要同时执行时插入「并行处理」。修改流程后，旧执行仍保留当时的版本。

![工作区概览，使用隔离环境中实际运行的示例数据](docs/images/overview.png)

## 在本机助手中调用工作流和录制

保存后，在设计器或录制器的「导出 Skill」旁点「安装 Skill」。选择「当前用户」或「指定项目」，勾选 DSH、Claude Code 或 Codex，安装后复制对应的命令。工作流库支持批量选择，「设置」里可以[统一管理本机 Skill](docs/USER_GUIDE.md#在本机助手中调用工作流和录制)。

例如，在 Claude Code 中输入 `/dws-workflow:上海仓复核` 或 `/dws-browser:查询库存`。请保持原 DSH 工作台运行。只安装你信任并愿意让助手读取结果的流程。

## 用 Skill 分享工作流和录制

在工作流库的「更多操作」、设计器的「更多工作流操作」或浏览器录制页点「导出 Skill → 下载 Skill ZIP」。工作流包会带上子工作流和节点选定版本的浏览器脚本。分享前请检查 `scripts/` 里的源码和 `references/` 里的网址、示例输入及业务数据。凭据库、执行记录和浏览器登录状态不会随包迁移。

接收方解压后进入含 `SKILL.md` 的目录，先审阅说明和脚本，再用 Node.js 22 或更高版本运行 `node scripts/import.mjs` 离线预览。确认目标地址和凭据绑定后，运行 `node scripts/import.mjs --api http://127.0.0.1:8787/api` 导入本机独立工作台。导入只会新建副本，工作流默认停用。详见[凭据映射、DSH 地址和单独回放](docs/USER_GUIDE.md#用-skill-分享工作流和录制)。

## 功能与运行条件

| 功能 | 可用条件 |
| --- | --- |
| 可视化编排、节点试运行、撤销、自动保存与异常恢复 | 独立模式或 DSH Web |
| 分支、循环、汇合、批次队列、重试、信号、人工审批与子工作流 | 内置执行引擎和 SQLite |
| 手动、Cron、间隔、文件、事件与 Webhook 触发 | 保存后按版本显式启用，手动运行无需启用 |
| HTTP、数据转换、文件与 SQLite 节点 | 本机服务，文件访问限制在数据目录下的 `triggers` |
| 浏览器录制、脚本库、回放与步骤截图 | [DSH 内置浏览器](docs/USER_GUIDE.md#浏览器录制) 支持原生会话、框选标注、回放和手动运行时复用登录。另支持 CDP 录制及独立 Playwright 执行 |
| 模型、AI 判断 | DSH 配置支持直接调用的模型提供方 |
| 普通助手 | DSH 直连模型或本机 dsh-agent-bridge 的 Claude Code |
| [Claude Code 自主执行](docs/COPILOT.md#用一句话完成浏览器任务) | 已登录的本机 Claude Code、dsh-agent-bridge、Playwright Chromium 和允许重复试跑的本机页面 |
| Agent 与 Skill 节点 | 支持子代理的 DSH 主会话及可用模型，按父会话解析资源 |
| 加密凭据与跨进程恢复敏感输入 | 启动前提供稳定的 `DSH_WORKFLOW_MASTER_KEY` |
| JavaScript、TypeScript、Python | 在「设置 → 代码执行」切换内置 WebAssembly 沙箱、Docker、Native 本机执行或关闭。默认使用 WebAssembly |

**Native 模式没有沙箱。** 代码使用当前用户权限访问文件、网络和系统命令。切换前请检查所有工作流及自动触发器。详见[代码执行模式](docs/INSTALLATION.md#代码执行模式)。

模型适配测试使用真实 DSH 宿主和离线测试提供方。外部模型的质量、费用及授权由配置的提供方决定。工作流可能访问网络、写入文件或执行外部操作，请先审阅导入内容、凭据引用和风险清单。

## 从源码运行

推荐使用 Node.js 26.13.1。同一仓库用 npm workspaces 管理前端、共享类型、运行内核和服务端。

```bash
git clone https://github.com/junyi-deep/dsh-workflow-studio.git
cd dsh-workflow-studio
npm ci
npx playwright install chromium
npm run dev
```

打开 [本地工作台](http://127.0.0.1:7100/)。API 默认监听 `127.0.0.1:8787`，数据位于 `.data`。使用现有数据库前先备份。环境变量由启动进程传入，详见 [.env.example](.env.example)。

## 开发与验收

```bash
npm run verify
npm run test:examples
npm run test:pipeline
npm run test:skill
npm run test:sandbox
```

- `verify` 构建前后端、生成 Schema、检查类型和 ESLint、运行单元及浏览器用例，并验证可独立安装的压缩包。浏览器测试默认使用隔离服务。
- `npm run test:pipeline -- --preview` 在隔离工作台中运行 32 节点的仓配样例，打印工作流、四段 CDP 录制和执行记录的本地链接。可在浏览器里修改、重跑，用 Ctrl+C 退出。详见[录制与串联](docs/USER_GUIDE.md#浏览器录制)。
- `npm run test:skill` 在两个隔离的工作台之间导出、导入 Skill，并用真实 Chromium 验证导入后的流程。
- `test:examples` 包含一次真实 GitHub API 请求，需要网络。`test:sandbox` 需要 Docker 和预拉取的镜像。
- 修改源码后，重新执行 `npm run build && npm run schema` 并同时提交生成的 `plugin/` 和 `schemas/`。发布前用干净的 DSH 配置重复安装检查。

[安装与升级](docs/INSTALLATION.md) · [用户指南](docs/USER_GUIDE.md) · [会话与编排](docs/COPILOT.md) · [架构](docs/ARCHITECTURE.md) · [节点 SDK](docs/NODE_SDK.md) · [验收计划](docs/TEST_PLAN.md) · [验证范围](DEVELOPMENT_PROGRESS.md)

[MIT License](LICENSE) · [第三方致谢](CREDITS.md)
