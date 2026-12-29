import { useState } from 'react'
import { ChevronRight, LocateFixed, Trash2 } from 'lucide-react'
import { ActionButton } from '@/components/action-button'
import type { Issue } from './graph'

type Props = {
  issues: Issue[]
  locate: (id?: string) => void
  canDelete: (id: string) => boolean
  remove: (id: string) => void
}

export function DrawingIssues({ issues, locate, canDelete, remove }: Props) {
  const [offset, setOffset] = useState(0)
  const index = offset % issues.length
  const { message, nodeId, code } = issues[index]
  return (
    <div className="graph-warning" role="group" aria-label="画布检查">
      <ActionButton
        label={nodeId ? '定位节点 · ' + message : '检查工作流 · ' + message}
        tooltip={message + ' · ' + (nodeId ? '点击定位节点' : '点击校验工作流')}
        variant="ghost"
        size="sm"
        onClick={() => locate(nodeId)}
      >
        <LocateFixed aria-hidden />
        <span className="truncate">
          {issues.length > 1 ? index + 1 + '/' + issues.length + ' · ' : ''}
          {message}
        </span>
      </ActionButton>
      {nodeId && code === 'ORPHAN_NODE' && canDelete(nodeId) && (
        <ActionButton
          label="删除未连接节点"
          tooltip={message.split('未连接')[0] + '未连接，删除后可撤销'}
          size="icon-sm"
          variant="ghost"
          onClick={() => remove(nodeId)}
        >
          <Trash2 />
        </ActionButton>
      )}
      {issues.length > 1 && (
        <ActionButton
          label="下一项问题"
          tooltip="查看并定位下一项待处理问题"
          variant="ghost"
          size="icon-sm"
          onClick={() => {
            const next = (index + 1) % issues.length
            setOffset(next)
            if (issues[next].nodeId) locate(issues[next].nodeId)
          }}
        >
          <ChevronRight />
        </ActionButton>
      )}
    </div>
  )
}
