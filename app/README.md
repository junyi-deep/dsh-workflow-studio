# Workflow Studio 前端

React 19、TypeScript、Vite 和 React Router 构建的工作台。React Flow 负责节点画布，Monaco 在用户打开高级编辑器时从本地资源加载。

## 本地启动

在仓库根目录使用 npm 工作区命令。环境要求见[项目说明](../README.md)。

```sh
npm ci
npx playwright install chromium
npm run dev
```

默认访问 [本地工作台](http://127.0.0.1:7100/)。开发服务器将 `/api` 和事件连接代理到本机 8787 端口。独立服务默认写入仓库下的 `.data/`，可用 `DSH_WORKFLOW_DATA` 指定独立数据目录。只开发前端且已有 API 时，可运行 `npm run dev -w dsh-workflow-studio-app`，默认端口为 3000。

## 目录与运行方式

| 位置 | 职责 |
| --- | --- |
| [src/App.tsx](src/App.tsx) | 路由与页面按需加载 |
| [src/components](src/components) | 导航、全局提示、通用控件、工作流差异与共享样式 |
| [src/pages](src/pages) | 各业务页及设计器、执行详情共用的 [workbench](src/pages/workbench) 组件 |
| [src/lib](src/lib) 与 [src/hooks](src/hooks) | API、鉴权、格式化、工作流脱敏、数据刷新与偏好 |
| [../packages/shared](../packages/shared) | 工作流定义、运行数据及校验规则 |

托管入口使用 `/workflow-studio/`。请求通过 [api.ts](src/lib/api.ts) 读取宿主注入的基础路径，静态资源和编辑器 Worker 使用相对路径。完整构建需从仓库根目录运行 `npm run build`。

## 验收范围

| 根目录命令 | 核查内容 |
| --- | --- |
| `npm run typecheck` 和 `npm run lint` | 类型契约与前端静态检查 |
| `npm run build:runtime` 后执行 `node scripts/verify-workbench.mjs` | 示例导入、草稿与并发保存、节点测试、编辑器按需加载、版本比较与恢复、凭据保护、历史日志、审批与信号 |
| `npm run build` 后执行 `npm run test:ui` | 浏览器全流程，含鉴权、失败续跑、截图解码、录制、计划、工作流库和模拟宿主路由 |

验收脚本会创建和修改测试数据。使用默认隔离环境，避免将 `DSH_UI_ORIGIN` 指向真实工作台。模拟宿主路由仅覆盖集成契约。真实 DSH 安装、活跃会话、模型与技能调用需要在相应环境中单独验证。

[产品目标](PRODUCT.md) · [设计与交互验收](DESIGN.md)
