# DSH Workflow Studio

在 DeepSeek Harness 中设计、运行和排查自动化工作流。设计器、执行中心和浏览器录制也可以在本机独立使用。

![真实工作流设计器，示例使用并行分支、模板和汇合节点](docs/images/designer.png)

## 安装到 DSH

[下载正式版本与 SHA-256 校验文件](https://github.com/junyi-deep/dsh-workflow-studio/releases/latest) · [安装指定版本](docs/INSTALLATION.md#安装指定版本)

插件支持 DSH 核心 `0.3.*`，包含该系列的预发布版。DSH Tauri 的桌面应用版本号与内置核心版本号相互独立。可通过桌面应用提供的 `dsh --version` 查询核心版本。

在 DSH Tauri 或 DSH Web 打开「插件 → 添加插件」，粘贴下面的完整仓库地址，点击「安装」。

```text
https://github.com/junyi-deep/dsh-workflow-studio
```

看到「已安装」后点击「立即启用」，然后打开左侧栏的 **Workflow Studio**。如果已关闭安装窗口，可在「已安装插件」中打开 `dsh-workflow-studio` 的开关。工作台使用 DSH 全局面板，点「展开工作台」可临时使用整个窗口。「还原」会保留当前画布和运行结果。

工作台跟随 DSH 的配色和字体。双击画布快速添加节点，拖线到空白处可续接下一步，双击连线可插入节点。底部工具栏提供自动布局、小地图和流光开关。

在设计器打开「AI 助手」，输入 `@` 搜索草稿节点、工作流及节点类型。助手可以编排流程、检查连接、用示例输入隔离试跑并尝试一次修复。预览满意后再应用。浏览器录制页也可直接描述目标，点「自动探索」让助手读取当前页面的控件并检查定位器。详见 [Copilot 引用与预览](docs/COPILOT.md)。

工作流库支持多级目录、批量移动、导入与导出。工作流包包含依赖的子工作流和固定版本的录制。可在[设置中指定默认工作区](docs/USER_GUIDE.md#选择工作区和绑定会话)，或为单条工作流指定工作区、绑定主会话。计划与定时触发器可用时间选择器或五段 Cron 配置。

使用命令行安装到 DSH Tauri 时，选择桌面应用实际使用的 `tauri` 配置。

```bash
dsh plugin --profile tauri add https://github.com/junyi-deep/dsh-workflow-studio
```

独立 Web 实例使用以下命令。图形界面和命令行均已在 DSH Web `0.3.0-rc.5` 验收。

```bash
dsh plugin --profile web add https://github.com/junyi-deep/dsh-workflow-studio
dsh plugin --profile web list
dsh --profile web
```

如果用命令行安装时宿主已运行，请重启 Web 配置。仓库已包含 `plugin/index.js` 和 `plugin/ui`，安装时无需克隆源码或自行构建。安装前可查看[宿主版本、浏览器和密钥配置](docs/INSTALLATION.md)。

## 第一次运行

1. 下载[数组筛选示例](examples/02-filter-map.json)，在工作流库点「导入」。确认画布上的筛选条件和映射表达式。
2. 点「保存」和「运行」，用示例数组开始执行。保存本身不会启动自动触发。
3. 打开执行详情，依次检查输入、输出、重试次数和日志。更改流程后，旧执行仍指向当时的版本。

![工作区概览，使用隔离环境中实际运行的示例数据](docs/images/overview.png)

## 用 Skill 分享工作流和录制

在工作流库的「更多操作」、设计器或浏览器录制页点「导出 Skill → 下载 Skill ZIP」。工作流包会带上子工作流和节点选定版本的浏览器脚本。分享前请检查 `scripts/` 里的源码和 `references/` 里的网址、示例输入及业务数据。凭据库、执行记录和浏览器登录状态不会随包迁移。

接收方解压后进入含 `SKILL.md` 的目录，先审阅说明和脚本，再用 Node.js 22 或更高版本运行 `node scripts/import.mjs` 离线预览。确认目标地址和凭据绑定后，运行 `node scripts/import.mjs --api http://127.0.0.1:8787/api` 导入本机独立工作台。导入只会新建副本，工作流默认停用。详见[凭据映射、DSH 地址和单独回放](docs/USER_GUIDE.md#用-skill-分享工作流和录制)。

## 功能与运行条件

| 功能 | 可用条件 |
| --- | --- |
| 可视化编排、节点试运行、撤销、草稿与历史比较 | 独立模式或 DSH Web |
| 分支、循环、汇合、批次队列、重试、信号、人工审批与子工作流 | 内置执行引擎和 SQLite |
| 手动、Cron、间隔、文件、事件与 Webhook 触发 | 保存后按版本显式启用，手动运行无需启用 |
| HTTP、数据转换、文件与 SQLite 节点 | 本机服务，文件访问限制在数据目录下的 `triggers` |
| 浏览器录制、脚本库、回放与步骤截图 | 录制可连接本机 CDP 或启动 Chromium。回放与执行使用独立 Playwright Chromium |
| 模型、AI 判断、Copilot | DSH 配置支持直接调用的模型提供方 |
| Agent 与 Skill 节点 | 支持子代理的 DSH 主会话及可用模型，按父会话解析资源 |
| 加密凭据与跨进程恢复敏感输入 | 启动前提供稳定的 `DSH_WORKFLOW_MASTER_KEY` |
| JavaScript、TypeScript、Python | 显式开启 Docker 沙箱并准备两张本地镜像 |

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

[安装与升级](docs/INSTALLATION.md) · [用户指南](docs/USER_GUIDE.md) · [Copilot 工具](docs/COPILOT.md) · [架构](docs/ARCHITECTURE.md) · [节点 SDK](docs/NODE_SDK.md) · [验收计划](docs/TEST_PLAN.md) · [验证范围](DEVELOPMENT_PROGRESS.md)

[MIT License](LICENSE) · [第三方致谢](CREDITS.md)
