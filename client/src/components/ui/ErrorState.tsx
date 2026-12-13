import { type ReactNode } from 'react'
import { AlertCircle, Compass } from 'lucide-react'
import { cn } from '../../lib/utils'
import { useTheme } from '../../store/theme.store'
import { Mascot } from '../layout/Mascot'

/**
 * A page, or a part of one, that could not be shown. `error` is something
 * that went wrong; `lost` is something that is not there. The wording stays
 * plain in every theme: Disky only changes the picture, never the message.
 */
export function ErrorState({ title, message, action, tone = 'error', className }: {
  title: string
  /** The technical reason, shown small and in monospace */
  message?: ReactNode
  action?: ReactNode
  tone?: 'error' | 'lost'
  className?: string
}) {
  const playful = useTheme() === 'playful'
  const Icon = tone === 'lost' ? Compass : AlertCircle
  return (
    <div role={tone === 'error' ? 'alert' : undefined} className={cn('card flex flex-col items-center justify-center gap-3 px-6 py-16 text-center', className)}>
      {playful
        ? <Mascot size={130} mood={tone === 'lost' ? 'worried' : 'dizzy'} className="mb-2" />
        : <Icon className={cn('h-10 w-10', tone === 'lost' ? 'text-amber-400' : 'text-red-400')} />}
      <p className="text-sm font-semibold text-gray-800">{title}</p>
      {message && <p className="max-w-md break-words font-mono text-xs text-gray-500">{message}</p>}
      {action && <div className="mt-2 flex flex-wrap items-center justify-center gap-3">{action}</div>}
    </div>
  )
}
