import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { Activity } from 'lucide-react'
import { Card, CardContent } from '../../components/ui/Card'
import { Sparkline } from '../../components/ui/LineChart'
import { LevelDot, MonitorHistoryModal } from '../../components/monitors/MonitorParts'
import { monitorsApi, describeMonitor, LEVEL_STYLE, type MonitorView } from '../../services/monitors.service'
import { cn, dbTypeLabel } from '../../lib/utils'

/** Every connection's monitors, problems first */
export default function MonitorsPage() {
  const [charting, setCharting] = useState<MonitorView | null>(null)
  const [onlyProblems, setOnlyProblems] = useState(false)
  const { data, isLoading } = useQuery({ queryKey: ['monitors', 'all'], queryFn: () => monitorsApi.list(), refetchInterval: 60_000 })
  const all = data?.data.data.monitors ?? []
  const counts = data?.data.data.counts
  const shown = onlyProblems ? all.filter((m) => m.level === 'WARNING' || m.level === 'CRITICAL' || m.level === 'UNKNOWN') : all

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex-1">
          <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-900">
            <Activity className="h-6 w-6 text-blue-600" />Monitors
          </h1>
          <p className="mt-0.5 text-sm text-gray-500">
            Read on every heartbeat for the connections that have it on. A change of level is sent to your notification channels.
          </p>
        </div>
        {counts && (
          <div className="flex gap-3 text-sm">
            <span className="text-red-600">{counts.critical} critical</span>
            <span className="text-amber-600">{counts.warning} warning</span>
            <span className="text-gray-500">{counts.unknown} unknown</span>
            <span className="text-emerald-600">{counts.ok} OK</span>
          </div>
        )}
        <label className="flex items-center gap-2 text-sm text-gray-600">
          <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
          Only problems
        </label>
      </div>

      <Card>
        <CardContent className="p-0">
          {isLoading ? (
            <div className="h-40 animate-pulse bg-gray-50" />
          ) : !all.length ? (
            <div className="px-6 py-12 text-center text-sm text-gray-500">
              No monitors yet. Turn the heartbeat on for a connection (edit the connection) and its monitors start on the next check.
            </div>
          ) : !shown.length ? (
            <div className="px-6 py-12 text-center text-sm text-gray-500">No problems right now.</div>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 text-left text-xs uppercase tracking-wide text-gray-400">
                  <th className="px-4 py-2 font-medium">Level</th>
                  <th className="px-4 py-2 font-medium">Connection</th>
                  <th className="px-4 py-2 font-medium">Monitor</th>
                  <th className="hidden px-4 py-2 font-medium md:table-cell">Last 12 h</th>
                  <th className="px-4 py-2 text-right font-medium">Value</th>
                  <th className="hidden px-4 py-2 text-right font-medium lg:table-cell">Checked</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {shown.map((m) => (
                  <tr key={m.id} onClick={() => setCharting(m)} className="cursor-pointer hover:bg-gray-50">
                    <td className="px-4 py-2.5">
                      <span className="flex items-center gap-2">
                        <LevelDot level={m.level} />
                        <span className={cn('text-xs', LEVEL_STYLE[m.level].text)}>{LEVEL_STYLE[m.level].label}</span>
                      </span>
                    </td>
                    <td className="px-4 py-2.5">
                      {m.connection && (
                        <Link to={`/connections/${m.connection.id}/info`} onClick={(e) => e.stopPropagation()} className="text-gray-800 hover:text-blue-600">
                          {m.connection.name}
                        </Link>
                      )}
                      {m.connection && <span className="ml-2 text-xs text-gray-400">{dbTypeLabel(m.connection.type)}</span>}
                    </td>
                    <td className="px-4 py-2.5 text-gray-700">
                      {m.label}
                      {m.lastError && <div className="max-w-md truncate text-xs text-amber-600" title={m.lastError}>{m.lastError}</div>}
                    </td>
                    <td className="hidden px-4 py-2.5 md:table-cell"><Sparkline points={m.spark ?? []} warnAt={m.warnAt} critAt={m.critAt} /></td>
                    <td className="px-4 py-2.5 text-right font-medium tabular-nums text-gray-700">{describeMonitor(m)}</td>
                    <td className="hidden px-4 py-2.5 text-right text-xs text-gray-400 lg:table-cell">
                      {m.lastCheckedAt ? new Date(m.lastCheckedAt).toLocaleTimeString() : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>
      {charting && (
        <MonitorHistoryModal m={charting} title={`${charting.label} · ${charting.connection?.name ?? ''}`} onClose={() => setCharting(null)} />
      )}
    </div>
  )
}
