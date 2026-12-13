import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react'
import { auditApi, type AuditLog } from '../../services/audit.service'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { TableSkeleton } from '../../components/ui/Skeleton'
import { cn, formatDate } from '../../lib/utils'
import { actionsIn, CATEGORIES, describeAudit, PROBLEM_ACTIONS, rawDetails, type Category, type Tone } from './describe'
import { CATEGORY_ICONS as ICONS, TONE_MARK } from './marks'
import { useConnectionNames } from './useConnectionNames'

const PAGE_SIZE = 50

const TONE_WORD: Partial<Record<Tone, { text: string; className: string }>> = {
  bad: { text: 'Problem', className: 'bg-red-100 text-red-700' },
  warn: { text: 'Worth a look', className: 'bg-amber-100 text-amber-700' },
}

const CHIP = 'px-3 py-1.5 rounded-full text-xs font-medium border transition-colors'
const chip = (on: boolean) => cn(CHIP, on ? 'bg-ink text-on-ink border-ink' : 'bg-surface text-gray-600 border-gray-200 hover:border-gray-300')

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()

/** "Today", "Yesterday", or the date in full */
function dayLabel(iso: string): string {
  const day = startOfDay(new Date(iso))
  const today = startOfDay(new Date())
  if (day === today) return 'Today'
  if (day === today - 86_400_000) return 'Yesterday'
  return new Date(iso).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: new Date(iso).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

function groupByDay(logs: AuditLog[]): { label: string; logs: AuditLog[] }[] {
  const groups: { label: string; logs: AuditLog[] }[] = []
  for (const log of logs) {
    const label = dayLabel(log.createdAt)
    const last = groups[groups.length - 1]
    if (last?.label === label) last.logs.push(log)
    else groups.push({ label, logs: [log] })
  }
  return groups
}

function Row({ log, names, open, onToggle }: { log: AuditLog; names: ReadonlyMap<string, string>; open: boolean; onToggle: () => void }) {
  const d = describeAudit(log, names)
  const Icon = ICONS[d.category]
  const details = rawDetails(log)
  const word = TONE_WORD[d.tone]
  return (
    <li>
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-gray-50">
        <span className={cn('mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full', TONE_MARK[d.tone])}>
          <Icon className="h-4 w-4" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-sm font-semibold text-gray-900">{d.title}</span>
            {d.subject && <span className="truncate text-sm text-gray-700">{d.subject}</span>}
            {word && <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-semibold', word.className)}>{word.text}</span>}
          </span>
          <span className="mt-0.5 block text-xs text-gray-500">
            {d.actorLabel}
            {d.facts.length > 0 && <> · {d.facts.join(' · ')}</>}
          </span>
          {d.error && <span className="mt-1 block break-words text-xs text-red-600">{d.error}</span>}
        </span>
        <time dateTime={log.createdAt} title={formatDate(log.createdAt)} className="figure shrink-0 pt-1 text-xs text-gray-500">{clock(log.createdAt)}</time>
        <ChevronDown className={cn('mt-1 h-4 w-4 shrink-0 text-gray-400 transition-transform', open && 'rotate-180')} aria-hidden />
      </button>
      {open && (
        <dl className="mb-2 ml-14 mr-3 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-xl bg-gray-50 px-4 py-3 text-xs">
          <dt className="text-gray-500">When</dt>
          <dd className="text-gray-800">{formatDate(log.createdAt)}</dd>
          <dt className="text-gray-500">Done by</dt>
          <dd className="text-gray-800">{d.actorLabel}</dd>
          {log.ipAddress && (<><dt className="text-gray-500">From address</dt><dd className="font-mono text-gray-800">{log.ipAddress}</dd></>)}
          {log.userAgent && (<><dt className="text-gray-500">Browser or client</dt><dd className="break-words text-gray-800">{log.userAgent}</dd></>)}
          {details.map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="text-gray-500">{key}</dt>
              <dd className="break-words font-mono text-gray-800">{value}</dd>
            </div>
          ))}
          <dt className="text-gray-500">Recorded as</dt>
          <dd className="font-mono text-gray-500">{log.action} · {log.resource}</dd>
        </dl>
      )}
    </li>
  )
}

/** Everything that happened on this account, newest first, in plain words */
export default function AuditLogsPage() {
  const [page, setPage] = useState(1)
  const [category, setCategory] = useState<Category | null>(null)
  const [problems, setProblems] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const names = useConnectionNames()

  // The server filters by action, so a category or "problems" becomes the list of actions it covers
  const inCategory = category ? actionsIn(category) : null
  const wanted = problems
    ? (inCategory ? PROBLEM_ACTIONS.filter((a) => inCategory.includes(a)) : PROBLEM_ACTIONS)
    : inCategory
  // A category with no problem actions in it can match nothing; ask for an action that does not exist
  const action = wanted ? (wanted.length ? wanted.join(',') : 'NONE') : undefined

  const { data, isLoading, refetch, isFetching } = useQuery({
    queryKey: ['audit-logs', page, action ?? 'all'],
    queryFn: () => auditApi.getAll({ page, limit: PAGE_SIZE, action }),
  })

  const logs = data?.data.data.logs ?? []
  const total = data?.data.data.total ?? 0
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const filtered = Boolean(category) || problems
  const pick = (next: Category | null) => { setCategory(next); setPage(1); setOpenId(null) }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-gray-900">Activity log</h1>
          <p className="mt-1 max-w-2xl text-sm text-gray-600">
            Everything that happened on your account, newest first: what you did, what DbBackup did on its own, and what AI agents did with their keys. Click any line for the full record.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching} aria-label="Refresh">
          <RefreshCw className={cn('h-4 w-4', isFetching && 'animate-spin')} />Refresh
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={chip(!category)} aria-pressed={!category} onClick={() => pick(null)}>Everything</button>
        {CATEGORIES.map((c) => {
          const Icon = ICONS[c.id]
          return (
            <button key={c.id} type="button" title={c.blurb} className={cn(chip(category === c.id), 'inline-flex items-center gap-1.5')} aria-pressed={category === c.id} onClick={() => pick(category === c.id ? null : c.id)}>
              <Icon className="h-3.5 w-3.5" aria-hidden />{c.label}
            </button>
          )
        })}
        <label className="ml-auto flex cursor-pointer items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" className="h-4 w-4 rounded border-gray-300" checked={problems} onChange={(e) => { setProblems(e.target.checked); setPage(1); setOpenId(null) }} />
          Only problems
        </label>
      </div>

      {isLoading ? (
        <div className="card p-6"><TableSkeleton rows={8} /></div>
      ) : logs.length === 0 ? (
        <EmptyState title={filtered ? 'Nothing matches' : 'Nothing has happened yet'}>
          {filtered
            ? (problems ? 'No problems on record here. Untick "Only problems" or pick another kind to see more.' : 'Nothing of this kind is on record. Pick another kind to see more.')
            : 'Sign-ins, backups, restores and changes will be listed here as they happen.'}
        </EmptyState>
      ) : (
        <div className="space-y-5">
          <p className="text-xs text-gray-500">
            {total.toLocaleString()} {total === 1 ? 'event' : 'events'}{filtered ? ' of this kind' : ' in all'}
            {totalPages > 1 && <> · showing {((page - 1) * PAGE_SIZE + 1).toLocaleString()} to {Math.min(total, page * PAGE_SIZE).toLocaleString()}</>}
          </p>
          {groupByDay(logs).map((group) => (
            <section key={group.label} className="card overflow-hidden">
              <h2 className="flex items-baseline justify-between border-b border-gray-100 px-5 py-3 text-sm font-semibold text-gray-900">
                {group.label}
                <span className="text-xs font-normal text-gray-500">{group.logs.length} {group.logs.length === 1 ? 'event' : 'events'}</span>
              </h2>
              <ul className="p-2">
                {group.logs.map((log) => (
                  <Row key={log.id} log={log} names={names} open={openId === log.id} onToggle={() => setOpenId(openId === log.id ? null : log.id)} />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-between">
          <span className="text-xs text-gray-500">Page {page} of {totalPages}</span>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => { setPage((p) => p - 1); setOpenId(null) }}>
              <ChevronLeft className="h-4 w-4" />Newer
            </Button>
            <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => { setPage((p) => p + 1); setOpenId(null) }}>
              Older<ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
