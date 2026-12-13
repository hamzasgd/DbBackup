import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { ArrowRight, ChevronDown, LineChart as ChartIcon } from 'lucide-react'
import { Sparkline } from '../../components/ui/LineChart'
import { EmptyState } from '../../components/ui/EmptyState'
import { Mascot, type Mood } from '../../components/layout/Mascot'
import { LevelDot, MonitorDetail, MonitorHistoryModal } from '../../components/monitors/MonitorParts'
import { monitorsApi, describeMonitor, formatMonitorValue, type MonitorLevel, type MonitorView } from '../../services/monitors.service'
import { useTheme } from '../../store/theme.store'
import { useNow } from '../../hooks/useNow'
import { cn, dbTypeLabel } from '../../lib/utils'
import { capital, countWord, span } from '../dashboard/useOverview'

type Filter = 'all' | 'problems'

// Worst first. "Could not check" sits with the problems: a monitor that cannot see is not a healthy one.
const RANK: Record<MonitorLevel, number> = { CRITICAL: 0, WARNING: 1, UNKNOWN: 2, OK: 3, OFF: 4, NOT_APPLICABLE: 5 }
const isProblem = (m: MonitorView) => m.level === 'CRITICAL' || m.level === 'WARNING' || m.level === 'UNKNOWN'
const isIdle = (m: MonitorView) => m.level === 'OFF' || m.level === 'NOT_APPLICABLE'

const LEVEL_WORD: Record<MonitorLevel, string> = {
  CRITICAL: 'Critical',
  WARNING: 'Warning',
  UNKNOWN: 'Could not check',
  OK: 'Healthy',
  OFF: 'Switched off',
  NOT_APPLICABLE: 'Not used here',
}
const LEVEL_TONE: Record<MonitorLevel, string> = {
  CRITICAL: 'bg-red-100 text-red-700',
  WARNING: 'bg-amber-100 text-amber-700',
  UNKNOWN: 'bg-gray-100 text-gray-700',
  OK: 'bg-green-100 text-green-700',
  OFF: 'bg-gray-100 text-gray-500',
  NOT_APPLICABLE: 'bg-gray-100 text-gray-500',
}
const EDGE: Partial<Record<MonitorLevel, string>> = {
  CRITICAL: 'border-l-4 border-l-red-500',
  WARNING: 'border-l-4 border-l-amber-500',
  UNKNOWN: 'border-l-4 border-l-gray-400',
}

/** "warning at 80%, critical at 95%", in the monitor's own unit */
function limits(m: MonitorView): string | null {
  if (m.warnAt === null && m.critAt === null) return null
  const parts: string[] = []
  if (m.warnAt !== null) parts.push(`warning ${m.direction === 'lower' ? 'below' : 'at'} ${formatMonitorValue(m.warnAt, m.unit)}`)
  if (m.critAt !== null) parts.push(`critical ${m.direction === 'lower' ? 'below' : 'at'} ${formatMonitorValue(m.critAt, m.unit)}`)
  return parts.join(', ')
}

/** "a", "a and b", "a, b and c", "a, b, c and 2 more" */
function nameList(names: string[]): string {
  if (names.length > 3) return `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`
  if (names.length < 2) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

interface Group {
  key: string
  name: string
  type: string | null
  connectionId: string | null
  monitors: MonitorView[]
  worst: MonitorLevel
  lastChecked: number | null
}

function groupByConnection(monitors: MonitorView[]): Group[] {
  const map = new Map<string, Group>()
  for (const m of monitors) {
    const key = m.connection?.id ?? m.connectionId ?? 'app'
    let g = map.get(key)
    if (!g) {
      g = { key, name: m.connection?.name ?? 'DbBackup itself', type: m.connection?.type ?? null, connectionId: m.connection?.id ?? null, monitors: [], worst: 'NOT_APPLICABLE', lastChecked: null }
      map.set(key, g)
    }
    g.monitors.push(m)
    if (RANK[m.level] < RANK[g.worst]) g.worst = m.level
    const t = m.lastCheckedAt ? new Date(m.lastCheckedAt).getTime() : null
    if (t !== null && (g.lastChecked === null || t > g.lastChecked)) g.lastChecked = t
  }
  for (const g of map.values()) g.monitors.sort((a, b) => RANK[a.level] - RANK[b.level] || a.label.localeCompare(b.label))
  return [...map.values()].sort((a, b) => RANK[a.worst] - RANK[b.worst] || a.name.localeCompare(b.name))
}

/** One problem, spelled out: where, what, how bad, for how long, and what the limit is */
function ProblemCard({ m, now, onHistory }: { m: MonitorView; now: number; onHistory: () => void }) {
  const lim = limits(m)
  return (
    <li className={cn('card p-5', EDGE[m.level])}>
      <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-72">
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn('rounded-full px-2.5 py-0.5 text-xs font-semibold', LEVEL_TONE[m.level])}>{LEVEL_WORD[m.level]}</span>
            <span className="text-xs text-gray-500">for {span(now - new Date(m.levelSince).getTime())}</span>
          </div>
          <h3 className="mt-2 text-base font-semibold text-gray-900">
            {m.label}
            {m.connection && <span className="font-normal text-gray-600"> on {m.connection.name}</span>}
          </h3>
          <p className="mt-1 max-w-prose text-sm text-gray-600">{m.description}</p>
        </div>
        <div className="flex-none text-right">
          <p className="figure text-2xl font-semibold text-gray-900">{m.level === 'UNKNOWN' ? '?' : describeMonitor(m)}</p>
          {lim && <p className="mt-0.5 text-xs text-gray-500">{lim}</p>}
          <Sparkline points={m.spark ?? []} warnAt={m.warnAt} critAt={m.critAt} className="ml-auto mt-2" />
        </div>
      </div>
      {m.level === 'UNKNOWN' && (
        <p className="mt-3 text-sm text-gray-700">
          DbBackup could not read this value, so it cannot say whether it is fine.{m.privilegeHint ? ` ${m.privilegeHint}` : ''}
        </p>
      )}
      <div className="mt-3"><MonitorDetail m={{ ...m, description: '' }} /></div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" onClick={onHistory} className="btn btn-outline btn-sm px-3 py-1.5 text-[13px] leading-5 gap-1.5">
          <ChartIcon className="h-3.5 w-3.5" />See its history
        </button>
        {m.connection && (
          <Link to={`/connections/${m.connection.id}/info`} className="inline-flex items-center gap-1 text-sm font-medium text-brand-600 hover:underline">
            Open {m.connection.name}<ArrowRight className="h-3.5 w-3.5" />
          </Link>
        )}
        {m.lastCheckedAt && <span className="ml-auto text-xs text-gray-500">checked {span(now - new Date(m.lastCheckedAt).getTime())} ago</span>}
      </div>
    </li>
  )
}

/** Everything watched on one database: the checks in use as rows, the unused ones folded away */
function GroupCard({ g, now, onHistory }: { g: Group; now: number; onHistory: (m: MonitorView) => void }) {
  const [showIdle, setShowIdle] = useState(false)
  const active = g.monitors.filter((m) => !isIdle(m))
  const idle = g.monitors.filter(isIdle)
  const bad = active.filter(isProblem).length
  const summary = active.length === 0
    ? 'nothing is being checked'
    : bad === 0
      ? `all ${active.length} checks healthy`
      : `${bad} of ${active.length} checks need a look`
  return (
    <section className="card overflow-hidden">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-gray-100 px-5 py-3.5">
        <LevelDot level={active.length ? g.worst : 'OFF'} />
        <h3 className="text-sm font-semibold text-gray-900">
          {g.connectionId
            ? <Link to={`/connections/${g.connectionId}/info`} className="hover:text-brand-600 hover:underline">{g.name}</Link>
            : g.name}
        </h3>
        {g.type && <span className="text-xs text-gray-500">{dbTypeLabel(g.type)}</span>}
        <span className={cn('text-xs', bad ? 'font-semibold text-amber-700' : 'text-gray-500')}>{summary}</span>
        {g.lastChecked !== null && <span className="ml-auto text-xs text-gray-500">checked {span(now - g.lastChecked)} ago</span>}
      </header>
      {active.length > 0 && (
        <ul className="divide-y divide-gray-100">
          {active.map((m) => (
            <li key={m.id}>
              <button type="button" onClick={() => onHistory(m)} title="See its history" className="flex w-full items-center gap-3 px-5 py-2.5 text-left hover:bg-gray-50">
                <LevelDot level={m.level} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-gray-800">{m.label}</span>
                  {isProblem(m) && <span className="block text-xs text-gray-500">{LEVEL_WORD[m.level]} for {span(now - new Date(m.levelSince).getTime())}</span>}
                </span>
                <Sparkline points={m.spark ?? []} warnAt={m.warnAt} critAt={m.critAt} className="hidden sm:block" />
                <span className="figure w-40 shrink-0 text-right text-sm font-medium text-gray-800">{m.level === 'UNKNOWN' ? 'could not check' : describeMonitor(m)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {idle.length > 0 && (
        <div className="border-t border-gray-100">
          <button type="button" onClick={() => setShowIdle(!showIdle)} aria-expanded={showIdle} className="flex w-full items-center gap-2 px-5 py-2.5 text-left text-xs text-gray-500 hover:bg-gray-50">
            <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', showIdle && 'rotate-180')} aria-hidden />
            {idle.length === 1 ? '1 more check is switched off or does not apply to this database' : `${idle.length} more checks are switched off or do not apply to this database`}
          </button>
          {showIdle && (
            <ul className="px-5 pb-3 text-xs text-gray-500">
              {idle.map((m) => <li key={m.id} className="flex justify-between gap-4 py-1"><span>{m.label}</span><span>{LEVEL_WORD[m.level]}</span></li>)}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}

/** What every watched database is doing right now: problems spelled out first, then each database's checks */
export default function MonitorsPage() {
  const theme = useTheme()
  const now = useNow(30_000)
  const [charting, setCharting] = useState<MonitorView | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const { data, isLoading } = useQuery({ queryKey: ['monitors', 'all'], queryFn: () => monitorsApi.list(), refetchInterval: 60_000 })
  const all = data?.data.data.monitors ?? []

  const active = all.filter((m) => !isIdle(m))
  const problems = active.filter(isProblem).sort((a, b) => RANK[a.level] - RANK[b.level] || new Date(a.levelSince).getTime() - new Date(b.levelSince).getTime())
  const count = (level: MonitorLevel) => active.filter((m) => m.level === level).length
  const groups = groupByConnection(all)
  const shownGroups = filter === 'problems' ? groups.filter((g) => g.monitors.some(isProblem)) : groups
  const affected = new Set(problems.map((m) => m.connection?.name ?? 'DbBackup itself'))

  const critical = count('CRITICAL')
  const mood: Mood = critical > 0 ? 'alarmed' : problems.length > 0 ? 'worried' : 'happy'
  const headline = problems.length === 0
    ? (groups.length === 1 ? 'Your database looks healthy.' : `All ${countWord(groups.length)} databases look healthy.`)
    : `${capital(countWord(problems.length))} ${problems.length === 1 ? 'thing needs' : 'things need'} a look${affected.size ? `, on ${nameList([...affected])}` : ''}.`

  const tiles: { level: MonitorLevel; n: number; hint: string }[] = [
    { level: 'CRITICAL', n: critical, hint: 'past the critical limit' },
    { level: 'WARNING', n: count('WARNING'), hint: 'past the warning limit' },
    { level: 'UNKNOWN', n: count('UNKNOWN'), hint: 'the value could not be read' },
    { level: 'OK', n: count('OK'), hint: 'within their limits' },
  ]

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-gray-900">Monitors</h1>
        <p className="mt-1 max-w-2xl text-sm text-gray-600">
          Each database with its heartbeat on is checked for trouble: too many connections, stuck queries, replication falling behind, disks filling up. When a check crosses its limit you are told on your notification channels.
        </p>
      </div>

      {isLoading ? (
        <div className="card h-40 animate-pulse" />
      ) : all.length === 0 ? (
        <EmptyState title="Nothing is being monitored yet" action={<Link to="/connections" className="btn btn-primary btn-sm px-3 py-1.5 text-[13px] leading-5">Go to connections</Link>}>
          Monitors run with a connection's heartbeat. Edit a connection, turn its heartbeat on, and its checks start on the next beat.
        </EmptyState>
      ) : (
        <>
          <section className="card flex flex-wrap items-center gap-x-8 gap-y-5 p-6">
            {theme === 'playful' && <Mascot size={110} mood={mood} wave />}
            <div className="min-w-0 flex-1 basis-80">
              <p className={cn('text-2xl font-semibold tracking-tight', problems.length ? 'text-gray-900' : 'text-green-700')}>{headline}</p>
              <p className="mt-1 text-sm text-gray-600">
                {active.length} {active.length === 1 ? 'check' : 'checks'} running across {groups.length} {groups.length === 1 ? 'database' : 'databases'}, refreshed every minute.
              </p>
            </div>
            <dl className="grid flex-none grid-cols-2 gap-3 sm:grid-cols-4">
              {tiles.map((t) => (
                <div key={t.level} title={t.hint} className={cn('rounded-xl px-4 py-2.5 text-center', t.n > 0 ? LEVEL_TONE[t.level] : 'bg-gray-50 text-gray-500')}>
                  <dd className="figure text-2xl font-semibold">{t.n}</dd>
                  <dt className="text-xs font-medium">{LEVEL_WORD[t.level]}</dt>
                </div>
              ))}
            </dl>
          </section>

          {problems.length > 0 && (
            <section>
              <h2 className="mb-3 text-sm font-semibold text-gray-900">Needs a look <span className="font-normal text-gray-500">· worst first</span></h2>
              <ul className="space-y-4">
                {problems.map((m) => <ProblemCard key={m.id} m={m} now={now} onHistory={() => setCharting(m)} />)}
              </ul>
            </section>
          )}

          <section>
            <div className="mb-3 flex flex-wrap items-center gap-3">
              <h2 className="text-sm font-semibold text-gray-900">By database <span className="font-normal text-gray-500">· click a check for its history</span></h2>
              {problems.length > 0 && (
                <div className="ml-auto flex rounded-lg border border-gray-200 p-0.5 text-xs">
                  {(['all', 'problems'] as Filter[]).map((f) => (
                    <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)} className={cn('rounded-md px-2.5 py-1', filter === f ? 'bg-ink text-on-ink' : 'text-gray-600 hover:bg-gray-50')}>
                      {f === 'all' ? 'All databases' : 'Only those with problems'}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="space-y-4">
              {shownGroups.map((g) => <GroupCard key={g.key} g={g} now={now} onHistory={setCharting} />)}
            </div>
          </section>
        </>
      )}

      {charting && (
        <MonitorHistoryModal m={charting} title={`${charting.label}${charting.connection ? ` · ${charting.connection.name}` : ''}`} onClose={() => setCharting(null)} />
      )}
    </div>
  )
}
