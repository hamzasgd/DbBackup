import { cn } from '../../lib/utils'

interface BadgeProps {
  className?: string
  children: React.ReactNode
}

/** A small tag. Its shape comes from the theme; pass the colours in className. */
export function Badge({ className, children }: BadgeProps) {
  return (
    <span className={cn('badge', className)}>
      {children}
    </span>
  )
}
