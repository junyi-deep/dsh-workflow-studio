# 安装、配置和升级

## 使用 GitHub 地址

插件声明支持 DeepSeek Harness 核心 `0.3.*` 和 `0.4.*`。范围 `>=0.3.0-0 <0.5.0-0` 覆盖两个系列的预发布版和正式版，排除 0.5 及其预发布版。版本检查以 DSH 核心为准，桌面应用另有版本号。

1. 在 DSH Tauri 或 DSH Web 打开「插件」，点击「添加插件」。
2. 粘贴 `https://github.com/junyi-deep/dsh-workflow-studio`。确认来源后点击「安装」，等待出现「已安装」及版本号。
3. 点击「立即启用」。如果已经关闭弹窗，找到「已安装插件」下的 `dsh-workflow-studio` 并打开开关。
4. 点击左侧栏的 **Workflow Studio**。进入工作区后检查左下角是否显示「DSH 已连接」和「实时更新已连接」。

## 从 DSH 0.3 升级到 0.4

只更新 Workflow Studio 时，可以继续使用原有内核。已有插件重新安装会保留启用状态。如果之前禁用了它，请在「已安装插件」中重新启用。

升级内核前，结束运行中的任务，关闭使用同一数据目录的宿主，备份完整的 `DSH_HOME`（默认 `~/.dsh`）和另行配置的工作流数据、浏览器产物及 Skill 目录。DSH 0.4 首次打开旧工作区时会迁移宿主存储格式。旧内核无法直接读取升级后的工作区。需要降级时，请使用升级前的备份。仅切换 profile 仍可能共用工作区和会话，测试不同内核应使用独立的 `DSH_HOME`。

启动 0.4 后，在「设置」检查 DSH 宿主版本和默认工作区，在工作流设置中核对会话绑定。项目级 Skill 使用工作区默认环境的主目录。路径不可用时请先在 DSH 中确认环境和项目目录。0.4 默认的子代理不再提供 `skillOutputSchema` 结构化返回，曾显式设置此项的宿主需移除该配置。普通 Skill 调用不受影响。

## 用命令行安装到 DSH Tauri

先启动一次 DSH Tauri，让它初始化自己的配置。使用桌面应用提供的命令行，确认 `dsh --version` 显示 0.3 或 0.4 系列。检查桌面宿主进程的 `--profile` 参数，按实际值选择 `desktop` 或 `tauri`。下例使用 `desktop`。

```bash
dsh --version
dsh plugin --profile desktop add https://github.com/junyi-deep/dsh-workflow-studio
dsh plugin --profile desktop list
```

等待宿主重新加载，检查侧栏和插件开关。如未刷新，请在当前任务结束后重新打开 DSH Tauri。卸载时使用相同的配置名执行 `dsh plugin --profile desktop remove dsh-workflow-studio`。

## 用命令行安装到独立 Web 实例

Web 验收环境为 DSH `0.3.0-rc.5` 和 `0.4.0-rc.1`、Node.js 26.13.1、pnpm 12.6 和 Git。两个内核均要求 Node.js `^24.22.3 || >=26.13.1`。请确认 DSH 进程可以从 PATH 执行 `git` 和 `pnpm`。若已有运行中的 Web 宿主，请在最后一步前退出该进程。

```bash
dsh plugin --profile web add https://github.com/junyi-deep/dsh-workflow-studio
dsh plugin --profile web list
dsh --profile web --dump-config
dsh --profile web
```

安装完成后，插件列表应包含 `dsh-workflow-studio`，最终配置也应出现同名插件行。界面通过宿主的 `/workflow-studio/` 访问，API 与实时事件走同源代理。请勿将带访问令牌的启动地址发给他人。若安装失败，先点「查看安装详情」。若无法访问 GitHub 或 npm，请检查 Git 与 pnpm 的代理配置。若遇到 `missing config key GIT_CONFIG_KEY_0`，请从正常登录终端启动 DSH，避免父进程注入的 Git 临时配置被安装器截断。

## 安装指定版本

从 [v0.3.0 发布页](https://github.com/junyi-deep/dsh-workflow-studio/releases/tag/v0.3.0) 下载 `dsh-workflow-studio-0.3.0.tgz` 和 `SHA256SUMS` 到同一目录。在该目录执行以下命令。安装包包含已构建的插件，保留在稳定的本地路径可供后续重装使用。

```bash
shasum -a 256 -c SHA256SUMS && dsh plugin --profile desktop add "$PWD/dsh-workflow-studio-0.3.0.tgz"
```

旧版桌面配置可将 `desktop` 换成 `tauri`，独立的 DSH Web 实例使用 `web`。在插件列表中确认版本和启用状态。

## 本地构建包

在仓库根目录运行以下命令，最后一条中的文件名以打包日志为准。

```bash
npm ci
npm run build
npm run schema
npm run test:package
dsh plugin --profile web add "$PWD/artifacts/dsh-workflow-studio-0.3.0.tgz"
```

`plugin/index.js` 包含本项目所有内部工作区的运行代码。安装器只需解析公开运行依赖。仓库中的 `private: true` 防止误发 npm，Git 和本地压缩包安装均不需要 npm 发布。

## 数据与密钥

| 运行方式 | 默认数据库 |
| --- | --- |
| DSH Tauri | 当前配置目录下的 `.dsh-workflow/workflow.sqlite`，通常为 `~/.dsh/profiles/tauri/.dsh-workflow/workflow.sqlite` |
| DSH Web 插件 | 进程工作目录下的 `.dsh-workflow/workflow.sqlite` |
| 独立工作台 | 进程工作目录下的 `.data/workflow.sqlite` |

插件可用 `DSH_WORKFLOW_DATA` 指定数据目录，或以更高优先级的 `DSH_WORKFLOW_DATABASE` 指定完整数据库路径。文件节点和文件触发器使用数据库同级的 `triggers` 子目录，截图等产物位于 `browser-artifacts`。

在系统密钥管理器生成并保管一个随机的 32 字节 Base64 密钥，启动服务前注入 `DSH_WORKFLOW_MASTER_KEY`。例如可使用 `openssl rand -base64 32` 生成一次。保留原值，重启时不要重新生成。未设置该值时，凭据写入不可用，包含敏感数据的执行副本只能在当前进程恢复。请使用凭据选择器，避免把秘密写入工作流定义、代码、普通文本或计划输入。

独立 API 默认仅本机访问。设置 `DSH_WORKFLOW_AUTH_TOKEN` 后，在前端连接弹窗输入相同的令牌。令牌保存在当前标签页的 sessionStorage 中。远程 API 还需显式设置 `DSH_WORKFLOW_ALLOW_REMOTE=true` 和 `HOST`，并另行配置受控网络、TLS 与访问控制。Vite 开发服务器适合本地调试。独立模式与插件不会自动共享数据库。

## 配置 AI 助手和节点

在 DSH 中配置可直接调用的模型，然后打开工作台「设置」检查 AI Copilot 是否可用。需要固定提供方和模型时，在启动 DSH 前设置 `DSH_WORKFLOW_PROVIDER` 和 `DSH_WORKFLOW_MODEL`。仅支持会话的 `acp-*` 提供方无法用于 Copilot。配置好模型后，可在设计器的「AI 助手」输入 `@` 选择节点并请求解释。详见 [Copilot 引用与预览](COPILOT.md)。

运行 Agent 或 Skill 节点需要宿主支持子代理。可在「设置」指定默认工作区，或在工作流设置绑定现有会话。参见[工作区与会话](USER_GUIDE.md#选择工作区和绑定会话)。

## 浏览器和代码执行

独立录制、回放和工作流执行优先使用 Playwright Chromium。缺少该浏览器时，Windows 会尝试已安装的 Edge、Chrome。每次使用临时用户目录。也可在启动宿主的同一操作系统账号下安装匹配版本。

```bash
npx playwright@1.66.1 install chromium
```

Linux 服务器可按 Playwright 提示安装系统依赖。手动录制需要可交互的图形桌面。`DSH_WORKFLOW_BROWSER_HEADLESS=true` 可供自动运行，`DSH_WORKFLOW_RECORDER_HEADLESS=true` 仅用于自动化验收。页面内任意 JavaScript 求值默认关闭，按操作录制的脚本可正常使用。

连接 CDP 需要浏览器主动开启调试端口。Windows 下可在 PowerShell 中启动独立的 Edge 调试窗口，再连接 `http://127.0.0.1:9222`。调试端口允许本机进程控制此窗口，请勿使用日常浏览器的用户目录。录制结束后关闭调试窗口。

```powershell
Start-Process msedge.exe ('--remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --user-data-dir="' + $env:TEMP + '\dsh-cdp"')
```

### 代码执行模式

在本机工作台打开「设置 → 代码执行 → 执行模式」。选择后自动保存到当前工作台的 SQLite 数据库。切换为 Native 需要确认，取消会保留原模式。切换从下一个代码节点开始生效，已启动的脚本继续使用原模式。脚本通过 `input` 读取输入，用 `return` 返回 JSON 结果。

| 模式 | 运行环境 |
| --- | --- |
| WebAssembly（默认） | QuickJS 和 CPython 3.11 使用虚拟文件系统，无法访问本机文件、网络或系统环境变量。内存设置限制 WebAssembly 线性内存 |
| Native | 以当前用户权限运行本机 Node.js 和 Python 3 子进程，无沙箱。可以访问文件、环境变量和网络，加载第三方模块，执行系统命令 |
| Docker | 使用本机预装的镜像，在隔离容器中执行 |
| 关闭 | 禁用三种语言的代码节点 |

**Native 影响整个工作台**，包括节点测试、导入的代码、已启用的触发器和计划任务。请先审查脚本及工作台访问权限。只有本机可以切换模式，能修改或执行工作流的其他用户仍可使用已启用的 Native 权限。超时和取消无法撤销脚本已经产生的外部操作。Node.js 的内存设置只控制 V8 老生代堆，Python 没有硬内存上限。

在 Node.js 26 上使用 WebAssembly 或 Native 执行 TypeScript 时，请使用可直接擦除的类型标注。枚举等需要生成 JavaScript 的语法请先转译。

Native 以宿主进程的当前目录为工作目录。需要切换到项目目录时，可在宿主启动环境设置 `DSH_WORKFLOW_NATIVE_CWD`，该目录必须已存在。JavaScript 和 TypeScript 支持 `require()` 和 `await import()`，使用宿主的 Node.js 运行时，TypeScript 先去除类型。Python 支持 `import` 和 `await`。Windows 优先使用系统的 `py -3`，激活虚拟环境时使用 `python`，其他平台使用 `python3`。可通过 `DSH_WORKFLOW_PYTHON` 指定解释器可执行文件路径。

显式设置 `DSH_WORKFLOW_SANDBOX`（`wasm`、`docker`、`native`、`off`）会固定模式，未识别值会关闭代码节点。移除该环境变量并重启后恢复界面保存的模式。宿主注入自定义代码执行器时优先使用该执行器。

如需 Docker 模式，先准备镜像，再在启动服务的环境中显式启用。

```bash
docker pull node:24-alpine
docker pull python:3.13-alpine
export DSH_WORKFLOW_SANDBOX=docker
```

每次执行均使用无网络、非 root、只读且不挂载主机文件的临时容器。脚本读取 `input` 并通过 `return` 返回可表示为 JSON 的值。镜像不会自动拉取。请仅向受信任的工作区开放 Docker 权限，并在启用前运行 `npm run test:sandbox`。

## 升级、回滚和卸载

1. 暂停计划和外部触发，等待运行完成。先停止宿主和所有使用同一数据库的服务。
2. 备份整个数据目录，包括数据库、WAL、SHM 和浏览器产物。单独备份密钥与当前插件版本。
3. 在宿主的插件管理里更新，或移除后按新地址重新安装。启动后核对工作流、凭据、最近执行和计划，再启用调度。
4. 回滚时恢复配套版本的插件、数据库和密钥。不要用旧服务直接写入已迁移的数据库。

```bash
dsh plugin --profile web remove dsh-workflow-studio
```

卸载不会主动擦除外部数据目录。请保留仍用于恢复历史执行的文件和密钥。
