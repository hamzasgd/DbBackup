import { type ReactNode } from 'react'
import { cn } from '../../lib/utils'

/**
 * What a list shows before it has anything in it. A dashed outline on the
 * paper, so it reads as an empty slot and not as a card with content.
 * Say what is missing, what filling it gets you, and offer the one action.
 */
export function EmptyState({ title, children, action, className }: {
  title: string
  children?: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('rounded-xl border border-dashed border-gray-300 px-6 py-8', className)}>
      <p className="text-sm font-semibold text-gray-900">{title}</p>
      {children && <p className="mt-1 max-w-prose text-sm text-gray-600">{children}</p>}
      {action && <div className="mt-4 flex flex-wrap items-center gap-3">{action}</div>}
    </div>
  )
}
