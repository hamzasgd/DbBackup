import api from '../lib/api'

export type MonitorLevel = 'OK' | 'WARNING' | 'CRITICAL' | 'UNKNOWN' | 'NOT_APPLICABLE' | 'OFF'
export type MonitorUnit = '%' | 's' | 'ms' | 'count' | 'days'

export interface MonitorTopUser { user: string; count: number }
export interface MonitorQuery { id: number; user: string | null; db: string | null; seconds: number; state: string | null; query: string; blockedBy?: number[] }
export interface MonitorAccess { id: string; name: string; open?: number; max?: number; percent?: number; days?: number; expiresAt?: string; calls?: number; failed?: number }

export interface MonitorView {
  id: string
  connectionId: string | null
  kind: string
  label: string
  description: string
  unit: MonitorUnit
  source: 'db' | 'app' | 'event'
  direction?: 'higher' | 'lower'
  privilegeHint: string | null
  defaults: { warnAt: number; critAt: number }
  warnAt: number | null
  critAt: number | null
  custom: boolean
  enabled: boolean
  level: MonitorLevel
  levelSince: string
  lastValue: number | null
  lastDetail: {
    connected?: number; max?: number; maxUsed?: number | null; refused?: number
    topUsers?: MonitorTopUser[]; limitedView?: boolean; states?: Record<string, number>
    running?: number; queries?: MonitorQuery[]
    accesses?: MonitorAccess[]
    checks?: number[]
    rowLockWaits?: number; tableLockWaits?: number
    total?: number; longQueryTime?: number
    reads?: number; requests?: number
    role?: 'replica' | 'standby' | 'primary'; source?: string; stopped?: string; lastError?: string
    replicas?: { name: string | null; addr: string | null; state: string | null; lag: number | null }[]
    sizeBytes?: number; sizeBefore?: number; since?: string; bytesPerDay?: number; diskBytes?: number; daysLeft?: number
    open?: number; age?: number; database?: string
    used?: number; policy?: string; evicted?: number
    byAddress?: { ip: string; count: number }[]; byUser?: { user: string; count: number }[]; byReason?: Record<string, number>
    statements?: { at: string; access: string; ip: string; sql: string }[]
    calls?: number; failed?: number
    previousBytes?: number; fileName?: string; previousFileName?: string
    tables?: { table: string; live: number; dead: number; percent: number; lastVacuum: string | null }[]
    dirty?: number; dirtyPercent?: number
    seconds?: number; usualSeconds?: number; compared?: number
  } | null
  options?: { diskBytes?: number }
  lastError: string | null
  lastCheckedAt: string | null
  spark?: { at: string; value: number | null }[]
  connection?: { id: string; name: string; type: string; heartbeatEnabled: boolean } | null
}

export interface MonitorPoint { at: string; value: number | null; min: number | null; max: number | null; level: string }
export type MonitorRange = '24h' | '7d' | '30d'

export const monitorsApi = {
  list: () =>
    api.get<{ success: boolean; data: { monitors: MonitorView[]; counts: { critical: number; warning: number; unknown: number; ok: number } } }>('/monitors'),
  forConnection: (connectionId: string) =>
    api.get<{ success: boolean; data: { heartbeatEnabled: boolean; monitors: MonitorView[] } }>(`/monitors/connection/${connectionId}`),
  update: (connectionId: string, kind: string, body: { enabled?: boolean; warnAt?: number | null; critAt?: number | null; options?: { diskBytes?: number | null } }) =>
    api.put<{ success: boolean; data: MonitorView }>(`/monitors/connection/${connectionId}/${kind}`, body),
  history: (id: string, range: MonitorRange) =>
    api.get<{ success: boolean; data: { monitor: MonitorView; range: MonitorRange; points: MonitorPoint[] } }>(`/monitors/${id}/history?range=${range}`),
  checkNow: (connectionId: string) =>
    api.post<{ success: boolean; data: MonitorView[] }>(`/monitors/connection/${connectionId}/check`),
}

export function formatMonitorValue(value: number | null | undefined, unit: MonitorUnit): string {
  if (value === null || value === undefined) return '—'
  const v = Math.round(value * 10) / 10
  if (unit === '%') return `${v}%`
  if (unit === 'count') return String(v)
  if (unit === 'days') return `${v} day${v === 1 ? '' : 's'}`
  return `${v} ${unit}`
}

/** "142 of 151 connections (94%)" and the like */
export function describeMonitor(m: Pick<MonitorView, 'kind' | 'lastValue' | 'lastDetail' | 'unit'>): string {
  const d = m.lastDetail ?? {}
  if (m.lastValue === null) return '—'
  if (m.kind === 'CONNECTIONS' && d.connected !== undefined && d.max !== undefined) return `${d.connected} / ${d.max} (${Math.round(m.lastValue)}%)`
  if (m.kind === 'LONG_QUERIES') return m.lastValue > 0 ? `${Math.round(m.lastValue)} s` : 'none running'
  if (m.kind === 'ACCESS_CONNECTIONS' && d.accesses?.[0]) return `${d.accesses[0].open} / ${d.accesses[0].max} (${Math.round(m.lastValue)}%)`
  if (m.kind === 'PG_IDLE_IN_TX') return m.lastValue > 0 ? `${Math.round(m.lastValue)} s` : 'none'
  if (m.kind === 'REPLICATION_LAG' && d.stopped) return 'stopped'
  if (m.kind === 'REPLICATION_LAG') return `${Math.round(m.lastValue)} s behind`
  if (m.kind === 'LOCK_WAITS') return `${m.lastValue} waiting`
  if (m.kind === 'DEADLOCKS' || m.kind === 'SLOW_QUERIES') return `${m.lastValue} / check`
  if (m.kind === 'DB_SIZE_GROWTH') return `${m.lastValue > 0 ? '+' : ''}${formatMonitorValue(m.lastValue, '%')} / 24 h`
  if (m.kind === 'GATEWAY_FAILED_LOGINS') return `${m.lastValue} / 15 min`
  if (m.kind === 'GATEWAY_BLOCKED') return `${m.lastValue} / check`
  if (m.kind === 'MCP_ACTIVITY') return `${m.lastValue} calls / h${d.failed ? ` (${d.failed} failed)` : ''}`
  if (m.kind === 'ACCESS_EXPIRY') return `in ${formatMonitorValue(m.lastValue, 'days')}`
  if (m.kind === 'BACKUP_SIZE_CHANGE') return m.lastValue >= 0 ? `${formatMonitorValue(m.lastValue, '%')} smaller` : `${formatMonitorValue(-m.lastValue, '%')} larger`
  if (m.kind === 'BACKUP_DURATION') return m.lastValue >= 0 ? `${formatMonitorValue(m.lastValue, '%')} longer` : `${formatMonitorValue(-m.lastValue, '%')} faster`
  if (m.kind === 'PG_DEAD_TUPLES') return `${formatMonitorValue(m.lastValue, '%')} dead`
  if (m.kind === 'MONGO_CACHE') return `${formatMonitorValue(m.lastValue, '%')} full`
  if (m.kind === 'OPEN_FILES' && d.open !== undefined && d.max !== undefined) return `${d.open} / ${d.max} (${Math.round(m.lastValue)}%)`
  return formatMonitorValue(m.lastValue, m.unit)
}

/** "1 h 5 min", "3 min 20 s", "40 s" */
export function formatSeconds(s: number): string {
  if (s >= 3600) return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`
  if (s >= 60) return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`
  return `${Math.round(s)} s`
}

export const LEVEL_STYLE: Record<MonitorLevel, { dot: string; text: string; label: string }> = {
  OK: { dot: 'bg-emerald-500', text: 'text-emerald-600', label: 'OK' },
  WARNING: { dot: 'bg-amber-500', text: 'text-amber-600', label: 'Warning' },
  CRITICAL: { dot: 'bg-red-500', text: 'text-red-600', label: 'Critical' },
  UNKNOWN: { dot: 'bg-gray-400', text: 'text-gray-500', label: 'Unknown' },
  NOT_APPLICABLE: { dot: 'bg-gray-200', text: 'text-gray-400', label: 'Not used' },
  OFF: { dot: 'bg-gray-200', text: 'text-gray-400', label: 'Off' },
}
