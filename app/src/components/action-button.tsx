import type { ComponentProps, ReactNode } from 'react'
import { LoaderCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'

type Props = ComponentProps<typeof Button> & {
  tooltip: string
  label: string
  loading?: boolean
  children: ReactNode
}
export function ActionButton({ tooltip, label, loading = false, children, disabled, ...props }: Props) {
  return (
    <Button
      {...props}
      disabled={disabled || loading}
      data-tip={tooltip}
      aria-label={label}
      aria-busy={loading || undefined}
    >
      {loading ? <LoaderCircle className="animate-spin" aria-hidden /> : children}
    </Button>
  )
}
