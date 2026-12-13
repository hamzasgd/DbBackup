import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Modal } from '../ui/Modal'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { LineChart } from '../ui/LineChart'
import { toast } from '../../store/toast.store'
import { cn, formatBytes, getApiErrorMessage } from '../../lib/utils'
import {
  monitorsApi, formatMonitorValue, LEVEL_STYLE,
  formatSeconds, type MonitorView, type MonitorRange, type MonitorLevel,
} from '../../services/monitors.service'

export function LevelDot({ level, className }: { level: MonitorLevel; className?: string }) {
  return <span className={cn('inline-block h-2.5 w-2.5 shrink-0 rounded-full', LEVEL_STYLE[level].dot, className)} title={LEVEL_STYLE[level].label} />
}

/** What the monitor last saw, beyond its number: who holds the connections, the long queries, the busy accesses */
export function MonitorDetail({ m }: { m: MonitorView }) {
  const d = m.lastDetail ?? {}
  return (
    <div className="space-y-3 text-xs text-gray-600">
      {m.description && <p className="text-gray-500">{m.description}</p>}
      {m.lastError && (
        <div className="rounded border border-amber-100 bg-amber-50 p-2 font-mono text-amber-700 break-words">{m.lastError}</div>
      )}
      {m.kind === 'CONNECTIONS' && (
        <div className="flex flex-wrap gap-x-6 gap-y-1">
          {d.maxUsed != null && <span>Most at once since restart: <b>{d.maxUsed}</b></span>}
          {!!d.refused && <span className="text-red-600">Refused since last check: <b>{d.refused}</b></span>}
          {d.states && <span>By state: {Object.entries(d.states).map(([s, n]) => `${s} ${n}`).join(', ')}</span>}
        </div>
      )}
      {!!d.topUsers?.length && (
        <div>
          <p className="mb-1 font-medium text-gray-700">Who holds them</p>
          <ul className="space-y-0.5">
            {d.topUsers.map((u) => <li key={u.user} className="font-mono">{u.user}: {u.count}</li>)}
          </ul>
          {d.limitedView && <p className="mt-1 text-amber-600">Only some sessions are visible. {m.privilegeHint}</p>}
        </div>
      )}
      {(m.kind === 'LONG_QUERIES' || m.kind === 'LOCK_WAITS' || m.kind === 'PG_IDLE_IN_TX') && (
        d.queries?.length ? (
          <div>
            <p className="mb-1 font-medium text-gray-700">
              {m.kind === 'LOCK_WAITS' ? 'Waiting for a lock' : m.kind === 'PG_IDLE_IN_TX' ? 'Idle in a transaction' : 'Running now'}
              {d.running !== undefined ? ` (${d.running})` : ''}
            </p>
            <ul className="space-y-1">
              {d.queries.map((q) => (
                <li key={q.id} className="rounded bg-gray-50 p-1.5">
                  <span className="font-medium">{q.seconds} s</span>
                  <span className="text-gray-400"> · {q.user ?? '?'}{q.db ? `@${q.db}` : ''}{q.state ? ` · ${q.state}` : ''}</span>
                  {!!q.blockedBy?.length && <span className="text-amber-600"> · blocked by pid {q.blockedBy.join(', ')}</span>}
                  <div className="mt-0.5 font-mono text-gray-700 break-all">{q.query}</div>
                </li>
              ))}
            </ul>
            {d.limitedView && <p className="mt-1 text-amber-600">{m.privilegeHint}</p>}
          </div>
        ) : m.lastValue !== null && <p>{m.kind === 'LOCK_WAITS' && d.rowLockWaits ? `${d.rowLockWaits} waiting for row locks.` : 'None right now.'}</p>
      )}
      {m.kind === 'LOCK_WAITS' && d.rowLockWaits !== undefined && !!d.queries?.length && (
        <p>Row lock waits: <b>{d.rowLockWaits}</b> · table/metadata lock waits: <b>{d.tableLockWaits ?? 0}</b></p>
      )}
      {(m.kind === 'DEADLOCKS' || m.kind === 'SLOW_QUERIES') && d.total !== undefined && (
        <p>
          {d.total} since the server started
          {m.kind === 'SLOW_QUERIES' && d.longQueryTime !== undefined && <> · counted when slower than long_query_time ({d.longQueryTime} s)</>}
        </p>
      )}
      {m.kind === 'CACHE_MISS' && d.requests !== undefined && (
        <p>{d.reads} of {d.requests} reads went to disk since the last check.</p>
      )}
      {m.kind === 'REPLICATION_LAG' && d.role && (
        <div className="space-y-0.5">
          <p>Role: <b>{d.role}</b>{d.source ? ` of ${d.source}` : ''}{d.stopped && <span className="text-red-600"> · {d.stopped}</span>}</p>
          {d.lastError && <p className="font-mono text-red-600 break-words">{d.lastError}</p>}
          {d.replicas?.map((r, i) => (
            <p key={i} className="font-mono">{r.name || r.addr || 'replica'}: {r.state ?? '?'}{r.lag != null ? `, ${Math.round(r.lag)} s behind` : ''}</p>
          ))}
        </div>
      )}
      {m.kind === 'REPLICATION_LAG' && m.level === 'NOT_APPLICABLE' && <p>This server is not a replica and has no replicas.</p>}
      {m.kind === 'DB_SIZE_GROWTH' && d.sizeBytes !== undefined && (
        <p>
          Size now <b>{formatBytes(d.sizeBytes)}</b>
          {d.sizeBefore !== undefined && <> · {formatBytes(d.sizeBefore)} 24 h ago</>}
          {d.bytesPerDay !== undefined && d.bytesPerDay > 0 && <> · about {formatBytes(d.bytesPerDay)} a day</>}
          {d.diskBytes !== undefined && <> · disk {formatBytes(d.diskBytes)}</>}
          {d.daysLeft !== undefined && <span className={d.daysLeft < 30 ? 'text-red-600' : ''}> · full in about {Math.max(0, Math.round(d.daysLeft))} days</span>}
        </p>
      )}
      {m.kind === 'PG_WRAPAROUND' && d.age !== undefined && (
        <p>Oldest transaction ID age <b>{d.age.toLocaleString()}</b>{d.database ? ` in ${d.database}` : ''}. A VACUUM (FREEZE) of that database brings it down.</p>
      )}
      {m.kind === 'REDIS_MEMORY' && d.used !== undefined && (
        <p>
          {formatBytes(d.used)}{d.max ? ` of ${formatBytes(d.max)}` : ' used, no maxmemory set'}
          {d.policy && <> · policy {d.policy}</>}
          {!!d.evicted && <span className="text-amber-600"> · {d.evicted} keys evicted since the last check</span>}
        </p>
      )}
      {!!d.accesses?.length && (
        <div>
          <p className="mb-1 font-medium text-gray-700">Accesses</p>
          <ul className="space-y-0.5">
            {d.accesses.map((a) => (
              <li key={a.id ?? a.name}>
                {a.name}:{' '}
                {a.days !== undefined ? `expires in ${a.days} days${a.expiresAt ? ` (${new Date(a.expiresAt).toLocaleString()})` : ''}`
                  : a.calls !== undefined ? `${a.calls} calls, ${a.failed ?? 0} failed`
                    : `${a.open} of ${a.max} (${Math.round(a.percent ?? 0)}%)`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {m.level === 'NOT_APPLICABLE' && ['ACCESS_CONNECTIONS', 'GATEWAY_FAILED_LOGINS', 'GATEWAY_BLOCKED', 'MCP_ACTIVITY'].includes(m.kind) && (
        <p>No database access is set up for this connection.</p>
      )}
      {m.level === 'NOT_APPLICABLE' && m.kind === 'ACCESS_EXPIRY' && <p>No access that is on has an end date.</p>}
      {(!!d.byAddress?.length || !!d.byUser?.length) && (
        <div className="grid gap-3 sm:grid-cols-3">
          {!!d.byAddress?.length && (
            <div>
              <p className="mb-1 font-medium text-gray-700">From</p>
              <ul className="space-y-0.5 font-mono">{d.byAddress.map((a) => <li key={a.ip}>{a.ip}: {a.count}</li>)}</ul>
            </div>
          )}
          {!!d.byUser?.length && (
            <div>
              <p className="mb-1 font-medium text-gray-700">Login names tried</p>
              <ul className="space-y-0.5 font-mono">{d.byUser.map((u) => <li key={u.user}>{u.user}: {u.count}</li>)}</ul>
            </div>
          )}
          {d.byReason && (
            <div>
              <p className="mb-1 font-medium text-gray-700">Why</p>
              <ul className="space-y-0.5">{Object.entries(d.byReason).map(([r, n]) => <li key={r}>{r}: {n}</li>)}</ul>
            </div>
          )}
        </div>
      )}
      {!!d.statements?.length && (
        <div>
          <p className="mb-1 font-medium text-gray-700">Latest refused</p>
          <ul className="space-y-1">
            {d.statements.map((q, i) => (
              <li key={i} className="rounded bg-gray-50 p-1.5">
                <span className="text-gray-400">{new Date(q.at).toLocaleTimeString()} · {q.access} · {q.ip}</span>
                <div className="mt-0.5 font-mono text-gray-700 break-all">{q.sql}</div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {m.kind === 'PG_DEAD_TUPLES' && d.tables !== undefined && (
        d.tables.length ? (
          <div>
            <p className="mb-1 font-medium text-gray-700">Most dead rows</p>
            <ul className="space-y-0.5">
              {d.tables.map((t) => (
                <li key={t.table}>
                  <span className="font-mono">{t.table}</span>: {t.percent}% ({t.dead.toLocaleString()} dead of {(t.live + t.dead).toLocaleString()})
                  {' '}· {t.lastVacuum ? `vacuumed ${new Date(t.lastVacuum).toLocaleString()}` : 'never vacuumed'}
                </li>
              ))}
            </ul>
          </div>
        ) : <p>No table with 10,000 rows or more.</p>
      )}
      {m.kind === 'MONGO_CACHE' && d.used !== undefined && (
        <p>
          {formatBytes(d.used)}{d.max ? ` of ${formatBytes(d.max)}` : ''}
          {d.dirty !== undefined && <> · {formatBytes(d.dirty)} not yet written ({d.dirtyPercent ?? 0}%)</>}
        </p>
      )}
      {m.kind === 'MONGO_CACHE' && m.level === 'NOT_APPLICABLE' && <p>This server does not use the WiredTiger storage engine.</p>}
      {m.kind === 'BACKUP_DURATION' && d.seconds !== undefined && (
        <p>
          {d.fileName}: took <b>{formatSeconds(d.seconds)}</b>
          {d.usualSeconds !== undefined && <> · usually {formatSeconds(d.usualSeconds)} (the middle of the last {d.compared})</>}
          {' '}· checked when each backup completes, so Check now does not change it.
        </p>
      )}
      {m.kind === 'BACKUP_SIZE_CHANGE' && d.sizeBytes !== undefined && (
        <p>
          {d.fileName}: <b>{formatBytes(d.sizeBytes)}</b>
          {d.previousBytes !== undefined && <> · the one before ({d.previousFileName}): {formatBytes(d.previousBytes)}</>}
          {' '}· checked when each backup completes, so Check now does not change it.
        </p>
      )}
    </div>
  )
}

/** Turn a monitor on or off and set its levels */
export function MonitorSettingsModal({ m, connectionId, onClose }: { m: MonitorView; connectionId: string; onClose: () => void }) {
  const qc = useQueryClient()
  const [enabled, setEnabled] = useState(m.enabled)
  const [warnAt, setWarnAt] = useState(String(m.warnAt ?? ''))
  const [critAt, setCritAt] = useState(String(m.critAt ?? ''))
  const [diskGb, setDiskGb] = useState(m.options?.diskBytes ? String(Math.round((m.options.diskBytes / 1024 ** 3) * 10) / 10) : '')
  const num = (s: string) => (s.trim() === '' ? null : Number(s))
  const save = useMutation({
    mutationFn: (body: { enabled?: boolean; warnAt?: number | null; critAt?: number | null; options?: { diskBytes?: number | null } }) => monitorsApi.update(connectionId, m.kind, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['monitors'] })
      toast.success('Monitor saved')
      onClose()
    },
    onError: (e) => toast.error(getApiErrorMessage(e, 'Could not save the monitor')),
  })
  const w = num(warnAt)
  const c = num(critAt)
  const disk = num(diskGb)
  const lower = m.direction === 'lower'
  const invalid = (w !== null && !Number.isFinite(w)) || (c !== null && !Number.isFinite(c))
    || (w !== null && c !== null && (lower ? w < c : w > c))
    || (disk !== null && !(disk > 0))
  const unit = m.unit === 'count' ? '' : ` (${m.unit})`
  return (
    <Modal open onClose={onClose} title={m.label}>
      <div className="space-y-4">
        <p className="text-sm text-gray-500">{m.description}</p>
        <label className="flex items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
          Check this on every heartbeat
        </label>
        <div className="grid grid-cols-2 gap-3">
          <Input label={`Warning at${unit}`} type="number" min={0} value={warnAt} onChange={(e) => setWarnAt(e.target.value)} hint={`Default ${m.defaults.warnAt}`} />
          <Input label={`Critical at${unit}`} type="number" min={0} value={critAt} onChange={(e) => setCritAt(e.target.value)} hint={`Default ${m.defaults.critAt}`} />
        </div>
        {m.kind === 'DB_SIZE_GROWTH' && (
          <Input
            label="Disk size (GB)"
            type="number"
            min={0}
            value={diskGb}
            onChange={(e) => setDiskGb(e.target.value)}
            hint="The disk the database is on. Set it for a “full in N days” estimate: under 30 days is a warning, under 7 critical."
          />
        )}
        {invalid && <p className="text-xs text-red-600">{lower ? 'The warning level must be a number no lower than the critical level.' : 'The warning level must be a number no higher than the critical level, and the disk size above 0.'}</p>}
        <div className="flex items-center justify-between pt-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => { setWarnAt(String(m.defaults.warnAt)); setCritAt(String(m.defaults.critAt)) }}
          >
            Use defaults
          </Button>
          <div className="flex gap-2">
            <Button variant="outline" onClick={onClose}>Cancel</Button>
            <Button
              loading={save.isPending}
              disabled={invalid}
              onClick={() => save.mutate({
                enabled,
                // The defaults are stored as "no own value", so later changes to the defaults still apply
                warnAt: w === m.defaults.warnAt ? null : w,
                critAt: c === m.defaults.critAt ? null : c,
                ...(m.kind === 'DB_SIZE_GROWTH' ? { options: { diskBytes: disk === null ? null : Math.round(disk * 1024 ** 3) } } : {}),
              })}
            >
              Save
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

/** A monitor's history over a day, a week or a month */
export function MonitorHistoryModal({ m, title, onClose }: { m: MonitorView; title?: string; onClose: () => void }) {
  const [range, setRange] = useState<MonitorRange>('24h')
  const { data, isLoading } = useQuery({
    queryKey: ['monitors', 'history', m.id, range],
    queryFn: () => monitorsApi.history(m.id, range),
  })
  const points = data?.data.data.points ?? []
  return (
    <Modal open onClose={onClose} title={title ?? m.label} className="max-w-3xl">
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm">
            <LevelDot level={m.level} />
            <span className={LEVEL_STYLE[m.level].text}>{LEVEL_STYLE[m.level].label}</span>
            <span className="text-gray-400">since {new Date(m.levelSince).toLocaleString()}</span>
          </div>
          <div className="flex rounded-lg border border-gray-200 p-0.5 text-xs">
            {(['24h', '7d', '30d'] as MonitorRange[]).map((r) => (
              <button
                key={r}
                onClick={() => setRange(r)}
                className={cn('rounded-md px-2.5 py-1', range === r ? 'bg-ink text-on-ink' : 'text-gray-600 hover:bg-gray-50')}
              >
                {r}
              </button>
            ))}
          </div>
        </div>
        {isLoading
          ? <div className="h-[220px] animate-pulse rounded bg-gray-50" />
          : <LineChart points={points} warnAt={m.warnAt} critAt={m.critAt} format={(v) => formatMonitorValue(v, m.unit)} />}
        <div className="flex gap-4 text-xs text-gray-500">
          <span><span className="mr-1 inline-block w-4 border-t-2 border-dashed border-amber-500 align-middle" />Warning {formatMonitorValue(m.warnAt, m.unit)}</span>
          <span><span className="mr-1 inline-block w-4 border-t-2 border-dashed border-red-500 align-middle" />Critical {formatMonitorValue(m.critAt, m.unit)}</span>
        </div>
        <MonitorDetail m={m} />
      </div>
    </Modal>
  )
}
