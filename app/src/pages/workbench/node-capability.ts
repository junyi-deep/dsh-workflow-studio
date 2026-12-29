import { createContext } from 'react'
import type { NodeDefinition } from '@/lib/types'

// Read the latest host capabilities without reloading or discarding the drawing.
export const RefreshCatalog = createContext<() => Promise<NodeDefinition[] | null>>(async () => null)

export function capability(item: NodeDefinition) {
  if (item.type.startsWith('code-')) {
    const image = item.type === 'code-python' ? 'python:3.13-alpine' : 'node:24-alpine'
    return {
      reason: '当前服务未启用 Docker 代码沙箱。',
      steps: [
        '在运行工作台的电脑上启动 Docker，拉取此脚本使用的镜像。',
        '在启动 DSH 或工作流服务的环境中设置沙箱开关，再重启服务。',
        '回到此工作流重新检测。执行脚本前请确认来源可信。',
      ],
      image,
      alternative: 'data-transform',
    }
  }
  if (item.type === 'model' || item.type === 'ai-decision')
    return {
      reason: '未检测到可用的 DSH 模型或本机 Claude Code。',
      steps: [
        '在 DSH 的模型设置中配置可直接调用的模型，或启用 dsh-agent-bridge 的 Claude Code 内核。',
        '使用本机 Claude Code 时，请先安装并登录，确认能在终端中调用。',
        '返回工作台重新检测，在节点参数中选择需要的模型。',
      ],
      alternative: item.type === 'ai-decision' ? 'if' : 'template',
    }
  if (item.type === 'agent' || item.type === 'skill') {
    const skill = item.type === 'skill'
    return {
      reason: skill ? '需要可用的 DSH 主会话、子 Agent 和技能目录。' : '需要可派发子任务的 DSH 主会话。',
      steps: [
        '在 DSH 中打开主会话，选择可用模型或支持子任务派发的 Agent Bridge 会话。',
        skill
          ? '在 DSH 中启用子 Agent，安装并启用要调用的技能。'
          : '确认 DSH 已启用子 Agent，添加节点后可在工作流设置中绑定会话。',
        '切回工作台，重新检测当前宿主。',
      ],
      alternative: 'subworkflow',
    }
  }
  if (item.category === 'browser')
    return {
      reason: '浏览器执行服务不可用。',
      steps: [
        '确认工作台已加载浏览器服务，并且服务所在的电脑已安装 Playwright Chromium。',
        '重新启动工作台，打开浏览器录制页检查连接状态，再返回此处检测。',
      ],
    }
  return {
    reason: /[\u4e00-\u9fff]/.test(item.unavailableReason ?? '')
      ? item.unavailableReason!
      : '当前宿主没有提供此能力。',
    steps: ['在工作台设置中的「连接与能力」核对运行环境。', '在 DSH 中启用所需服务后返回此处重新检测。'],
  }
}
