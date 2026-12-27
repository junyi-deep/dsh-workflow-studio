import { AlertCircle, Inbox, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

export function PageLoading({ rows = 4 }: { rows?: number }) {
  return (
    <div className="space-y-3 py-4" aria-label="正在加载">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-16 w-full" />
      ))}
    </div>
  )
}

export function ErrorState({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-col items-start gap-3 rounded-lg border border-[var(--yi-danger)]/30 bg-[var(--yi-danger-soft)] p-4 text-sm sm:flex-row sm:items-center"
    >
      <AlertCircle className="size-5 shrink-0 text-[var(--yi-danger)]" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="font-medium">数据加载失败</p>
        <p className="mt-0.5 text-muted-foreground">{message}</p>
      </div>
      <Button variant="outline" size="sm" onClick={retry}>
        <RefreshCw aria-hidden />
        重试
      </Button>
    </div>
  )
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string
  description: string
  action?: React.ReactNode
}) {
  return (
    <div className="flex flex-col items-center px-6 py-16 text-center">
      <Inbox className="mb-3 size-7 text-muted-foreground" aria-hidden />
      <h3 className="font-medium">{title}</h3>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">{description}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  )
}
