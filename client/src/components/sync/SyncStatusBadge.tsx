import { Badge } from '../ui/Badge'

interface SyncStatusBadgeProps {
  status?: 'ACTIVE' | 'PAUSED' | 'FAILED' | 'STOPPED' | 'RUNNING' | 'PENDING'
}

const statusConfig: Record<string, { label: string; color: string }> = {
  ACTIVE: { label: 'Active', color: 'bg-green-100 text-green-700' },
  PAUSED: { label: 'Paused', color: 'bg-amber-100 text-amber-700' },
  FAILED: { label: 'Failed', color: 'bg-red-100 text-red-700' },
  STOPPED: { label: 'Stopped', color: 'bg-gray-100 text-gray-700' },
  RUNNING: { label: 'Running', color: 'bg-brand-100 text-brand-700' },
  PENDING: { label: 'Pending', color: 'bg-brand-100 text-brand-700' }
}

export function SyncStatusBadge({ status }: SyncStatusBadgeProps) {
  const config = status ? statusConfig[status] : null
  
  if (!config) {
    return (
      <Badge className="bg-gray-100 text-gray-700">
        Unknown
      </Badge>
    )
  }
  
  return (
    <Badge className={config.color}>
      {config.label}
    </Badge>
  )
}
