import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Activity, ChevronDown, ChevronRight, LineChart as ChartIcon, RefreshCw, Settings2 } from 'lucide-react'
import { Sparkline } from '../ui/LineChart'
import { toast } from '../../store/toast.store'
import { cn, getApiErrorMessage } from '../../lib/utils'
import { monitorsApi, describeMonitor, LEVEL_STYLE, type MonitorView } from '../../services/monitors.service'
import { LevelDot, MonitorDetail, MonitorHistoryModal, MonitorSettingsModal } from './MonitorParts'

/** A connection's monitors, under its heartbeat on the connection page */
export function MonitorsCard({ connectionId }: { connectionId: string }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState<string | null>(null)
  const [editing, setEditing] = useState<MonitorView | null>(null)
  const [charting, setCharting] = useState<MonitorView | null>(null)
  const { data } = useQuery({
    queryKey: ['monitors', 'connection', connectionId],
    queryFn: () => monitorsApi.forConnection(connectionId),
    refetchInterval: 60_000,
  })
  const check = useMutation({
    mutationFn: () => monitorsApi.checkNow(connectionId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['monitors'] }),
    onError: (e) => toast.error(getApiErrorMessage(e, 'Could not check the monitors')),
  })

  const info = data?.data.data
  if (!info || !info.monitors.length) return null

  return (
    <div className="rounded-xl border border-gray-200 bg-white">
      <div className="flex items-center gap-3 border-b border-gray-100 px-4 py-3">
        <Activity className="h-4 w-4 text-blue-600" />
        <h2 className="text-sm font-semibold text-gray-900">Monitors</h2>
        {!info.heartbeatEnabled && (
          <span className="text-xs text-amber-600">Checked only with the heartbeat on (edit the connection), or with Check now</span>
        )}
        <button
          onClick={() => check.mutate()}
          disabled={check.isPending}
          className="ml-auto flex items-center gap-1.5 rounded-lg border border-gray-200 px-2.5 py-1 text-xs text-gray-600 hover:bg-gray-50 disabled:opacity-50"
        >
          <RefreshCw className={cn('h-3.5 w-3.5', check.isPending && 'animate-spin')} />
          Check now
        </button>
      </div>
      <ul className="divide-y divide-gray-100">
        {info.monitors.map((m) => {
          const expanded = open === m.id
          return (
            <li key={m.id}>
              <div className="flex items-center gap-3 px-4 py-2.5">
                <button onClick={() => setOpen(expanded ? null : m.id)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
                  {expanded ? <ChevronDown className="h-4 w-4 shrink-0 text-gray-400" /> : <ChevronRight className="h-4 w-4 shrink-0 text-gray-400" />}
                  <LevelDot level={m.level} />
                  <span className="truncate text-sm text-gray-800">{m.label}</span>
                  <span className={cn('text-xs', LEVEL_STYLE[m.level].text)}>{LEVEL_STYLE[m.level].label}</span>
                </button>
                {m.enabled && <Sparkline points={m.spark ?? []} warnAt={m.warnAt} critAt={m.critAt} className="hidden sm:block" />}
                <span className="w-36 text-right text-sm font-medium tabular-nums text-gray-700">{m.enabled ? describeMonitor(m) : '—'}</span>
                <button onClick={() => setCharting(m)} className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-700" title="History">
                  <ChartIcon className="h-4 w-4" />
                </button>
                <button onClick={() => setEditing(m)} className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-700" title="Settings">
                  <Settings2 className="h-4 w-4" />
                </button>
              </div>
              {expanded && (
                <div className="px-11 pb-3">
                  <MonitorDetail m={m} />
                  {m.lastCheckedAt && <p className="mt-2 text-xs text-gray-400">Last check {new Date(m.lastCheckedAt).toLocaleString()}</p>}
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {editing && <MonitorSettingsModal m={editing} connectionId={connectionId} onClose={() => setEditing(null)} />}
      {charting && <MonitorHistoryModal m={charting} onClose={() => setCharting(null)} />}
    </div>
  )
}
