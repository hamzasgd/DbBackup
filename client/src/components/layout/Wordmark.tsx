import { useTheme } from '../../store/theme.store'
import { cn } from '../../lib/utils'
import { Mascot } from './Mascot'

/** The product name, drawn the way the current theme draws it */
export function Wordmark({ className }: { className?: string }) {
  const theme = useTheme()
  return (
    <span className={cn('wordmark', className)}>
      {theme === 'playful' ? <Mascot size={34} /> : <span className="wordmark-glyph" aria-hidden />}
      DbBackup
    </span>
  )
}
