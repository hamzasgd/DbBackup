import { cn } from '../../lib/utils'

/**
 * One figure with its label. `tone` is a state, not a decoration: leave it out
 * unless the number is something to worry about (amber, red) or confirm (green).
 */
export function StatCard({
  icon: Icon, label, value, sub, tone = 'neutral', className,
}: {
  icon?: React.ElementType
  label: string
  value: string | number
  sub?: React.ReactNode
  tone?: 'neutral' | 'green' | 'amber' | 'red'
  className?: string
}) {
  const dot = { neutral: null, green: 'bg-green-500', amber: 'bg-amber-500', red: 'bg-red-500' }[tone]
  return (
    <div className={cn('card px-5 py-4 min-w-0', className)}>
      <p className="flex items-center gap-1.5 text-xs text-gray-500">
        {Icon && <Icon className="h-3.5 w-3.5 shrink-0 text-gray-400" aria-hidden />}
        <span className="truncate">{label}</span>
        {dot && <span className={cn('ml-auto h-2 w-2 rounded-full shrink-0', dot)} />}
      </p>
      <p className="figure mt-2 text-2xl font-medium leading-none text-gray-900">{value}</p>
      {sub && <p className="mt-2 text-xs text-gray-500 truncate">{sub}</p>}
    </div>
  )
}
