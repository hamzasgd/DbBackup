import api from '../lib/api'

export type MonitorLevel = 'OK' | 'WARNING' | 'CRITICAL' | 'UNKNOWN' | 'NOT_APPLICABLE' | 'OFF'
export type MonitorUnit = '%' | 's' | 'ms' | 'count'

export interface MonitorTopUser { user: string; count: number }
export interface MonitorQuery { id: number; user: string | null; db: string | null; seconds: number; state: string | null; query: string }
export interface MonitorAccess { id: string; name: string; open: number; max: number; percent: number }

export interface MonitorView {
  id: string
  connectionId: string | null
  kind: string
  label: string
  description: string
  unit: MonitorUnit
  source: 'db' | 'app'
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
  } | null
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
  update: (connectionId: string, kind: string, body: { enabled?: boolean; warnAt?: number | null; critAt?: number | null }) =>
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
  return `${v} ${unit}`
}

/** "142 of 151 connections (94%)" and the like */
export function describeMonitor(m: Pick<MonitorView, 'kind' | 'lastValue' | 'lastDetail' | 'unit'>): string {
  const d = m.lastDetail ?? {}
  if (m.lastValue === null) return '—'
  if (m.kind === 'CONNECTIONS' && d.connected !== undefined && d.max !== undefined) return `${d.connected} / ${d.max} (${Math.round(m.lastValue)}%)`
  if (m.kind === 'LONG_QUERIES') return m.lastValue > 0 ? `${Math.round(m.lastValue)} s` : 'none running'
  if (m.kind === 'ACCESS_CONNECTIONS' && d.accesses?.[0]) return `${d.accesses[0].open} / ${d.accesses[0].max} (${Math.round(m.lastValue)}%)`
  return formatMonitorValue(m.lastValue, m.unit)
}

export const LEVEL_STYLE: Record<MonitorLevel, { dot: string; text: string; label: string }> = {
  OK: { dot: 'bg-emerald-500', text: 'text-emerald-600', label: 'OK' },
  WARNING: { dot: 'bg-amber-500', text: 'text-amber-600', label: 'Warning' },
  CRITICAL: { dot: 'bg-red-500', text: 'text-red-600', label: 'Critical' },
  UNKNOWN: { dot: 'bg-gray-400', text: 'text-gray-500', label: 'Unknown' },
  NOT_APPLICABLE: { dot: 'bg-gray-200', text: 'text-gray-400', label: 'Not used' },
  OFF: { dot: 'bg-gray-200', text: 'text-gray-400', label: 'Off' },
}
