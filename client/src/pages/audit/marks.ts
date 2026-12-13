import { Bot, DatabaseBackup, HeartPulse, PencilLine, ShieldCheck, type LucideIcon } from 'lucide-react'
import type { Category, Tone } from './describe'

/** The icon for each kind of event, shared by the Activity log and the alerts bubble */
export const CATEGORY_ICONS: Record<Category, LucideIcon> = {
  backups: DatabaseBackup,
  health: HeartPulse,
  security: ShieldCheck,
  ai: Bot,
  changes: PencilLine,
}

/** The round marker behind that icon: red for a problem, amber for a look, green for good news */
export const TONE_MARK: Record<Tone, string> = {
  bad: 'bg-red-100 text-red-700',
  warn: 'bg-amber-100 text-amber-700',
  good: 'bg-green-100 text-green-700',
  plain: 'bg-gray-100 text-gray-600',
}
