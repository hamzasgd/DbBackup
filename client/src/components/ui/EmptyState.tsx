import { type ReactNode } from 'react'
import { cn } from '../../lib/utils'
import { useTheme } from '../../store/theme.store'
import { Mascot } from '../layout/Mascot'

/**
 * What a list shows before it has anything in it. A dashed outline on the
 * paper, so it reads as an empty slot and not as a card with content.
 * Say what is missing, what filling it gets you, and offer the one action.
 * In the Playful theme Disky waves from the empty slot.
 */
export function EmptyState({ title, children, action, className }: {
  title: string
  children?: ReactNode
  action?: ReactNode
  className?: string
}) {
  const playful = useTheme() === 'playful'
  return (
    <div className={cn('rounded-xl border border-dashed border-gray-300 px-6 py-8', playful && 'flex flex-wrap items-center gap-x-7 gap-y-4', className)}>
      {playful && <Mascot size={96} wave />}
      <div className="min-w-0 flex-1 basis-64">
        <p className="text-sm font-semibold text-gray-900">{title}</p>
        {children && <p className="mt-1 max-w-prose text-sm text-gray-600">{children}</p>}
        {action && <div className="mt-4 flex flex-wrap items-center gap-3">{action}</div>}
      </div>
    </div>
  )
}
