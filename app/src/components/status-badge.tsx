import { CircleCheck, CirclePause, CircleX, Clock3, LoaderCircle, MinusCircle } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { stateLabels } from '@/lib/format'
import type { ExecutionState, NodeRunState } from '@/lib/types'

export function StatusBadge({ state }: { state: ExecutionState | NodeRunState | null }) {
  if (!state) return <span className="text-xs text-muted-foreground">尚未运行</span>
  const running = ['RUNNING', 'RETRYING', 'QUEUED', 'CREATED', 'READY'].includes(state)
  const success = state === 'SUCCESS'
  const failed = ['FAILED', 'CANCELLED'].includes(state)
  const paused = ['PAUSED', 'WAITING', 'PENDING'].includes(state)
  const Icon = running
    ? LoaderCircle
    : success
      ? CircleCheck
      : failed
        ? CircleX
        : paused
          ? CirclePause
          : state === 'SKIPPED'
            ? MinusCircle
            : Clock3
  return (
    <Badge
      variant="outline"
      className={`gap-1.5 border-transparent px-2 py-1 text-xs font-medium ${success ? 'bg-[var(--yi-success-soft)] text-[var(--yi-success)]' : failed ? 'bg-[var(--yi-danger-soft)] text-[var(--yi-danger)]' : paused ? 'bg-[var(--yi-warning-soft)] text-[var(--yi-warning)]' : 'bg-secondary text-secondary-foreground'}`}
    >
      <Icon className={`size-3.5 ${running ? 'animate-spin' : ''}`} aria-hidden />
      {stateLabels[state]}
    </Badge>
  )
}
