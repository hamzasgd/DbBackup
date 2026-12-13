import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowRight, Bell } from 'lucide-react'
import { auditApi } from '../../services/audit.service'
import { ALERT_ACTIONS, describeAudit, pageFor } from '../../pages/audit/describe'
import { CATEGORY_ICONS, TONE_MARK } from '../../pages/audit/marks'
import { useConnectionNames } from '../../pages/audit/useConnectionNames'
import { ago, capital, countWord, DAY } from '../../pages/dashboard/useOverview'
import { useNow } from '../../hooks/useNow'
import { useAlertsStore } from '../../store/alerts.store'
import { useTheme } from '../../store/theme.store'
import { cn } from '../../lib/utils'
import { Mascot, type Mood } from './Mascot'

const ACTIONS = ALERT_ACTIONS.join(',')

/**
 * The corner bubble that says what happened while you were not looking:
 * failed backups, monitors changing level, databases going quiet, refused
 * sign-ins, new agent keys. It is a short reading list, not a chat. In the
 * Playful theme the button is Disky, whose face is the worst unread thing;
 * elsewhere it is a bell.
 */
export function AlertsBubble() {
  const playful = useTheme() === 'playful'
  const navigate = useNavigate()
  const now = useNow(30_000)
  const seenAt = useAlertsStore((s) => s.seenAt)
  const markSeen = useAlertsStore((s) => s.markSeen)
  const [open, setOpen] = useState(false)
  // What counted as new when the panel was opened, so the "new" marks stay while it is being read
  const [since, setSince] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const names = useConnectionNames()

  const { data, isError } = useQuery({
    queryKey: ['alerts'],
    queryFn: () => auditApi.getAll({ limit: 30, action: ACTIONS }),
    refetchInterval: 60_000,
  })

  const items = useMemo(
    () => (data?.data.data.logs ?? []).map((log) => ({ log, d: describeAudit(log, names), at: new Date(log.createdAt).getTime() })),
    [data, names],
  )

  // Never opened in this browser: only the last day counts as new, not the whole history
  const cutoff = seenAt ?? now - DAY
  const fresh = items.filter((i) => i.at > cutoff)
  const mood: Mood = fresh.some((i) => i.d.tone === 'bad') ? 'alarmed' : fresh.some((i) => i.d.tone === 'warn') ? 'worried' : 'happy'
  const wereNew = items.filter((i) => i.at > since).length

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      button.current?.focus()
    }
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onDown)
    }
  }, [open])

  const toggle = () => {
    if (!open) {
      setSince(cutoff)
      markSeen(Date.now())
    }
    setOpen(!open)
  }

  const label = fresh.length ? `Alerts, ${fresh.length} new` : 'Alerts, nothing new'

  return (
    <div ref={root} className="alerts">
      {open && (
        <section role="dialog" aria-label="Alerts" className="card alerts-panel">
          <header className="border-b border-gray-100 px-5 py-4">
            <h2 className="text-sm font-semibold text-gray-900">
              {wereNew === 0 ? 'Nothing new since you last looked' : `${capital(countWord(wereNew))} new ${wereNew === 1 ? 'thing' : 'things'} since you last looked`}
            </h2>
            <p className="mt-0.5 text-xs text-gray-500">Problems, warnings and the odd piece of good news. Everything else is in the Activity log.</p>
          </header>

          {items.length === 0 ? (
            <p className="px-5 py-8 text-center text-sm text-gray-600">
              {isError ? 'The alerts could not be loaded just now.' : 'Nothing to tell you yet. Problems and warnings will turn up here.'}
            </p>
          ) : (
            <ul className="alerts-list">
              {items.map(({ log, d, at }) => {
                const Icon = CATEGORY_ICONS[d.category]
                const isNew = at > since
                return (
                  <li key={log.id}>
                    <button type="button" className="alerts-row" onClick={() => { setOpen(false); navigate(pageFor(log)) }}>
                      <span className={cn('grid h-8 w-8 shrink-0 place-items-center rounded-full', TONE_MARK[d.tone])}>
                        <Icon className="h-4 w-4" aria-hidden />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm text-gray-900">
                          <span className="font-semibold">{d.title}</span>
                          {d.subject && <span className="text-gray-700"> · {d.subject}</span>}
                        </span>
                        {d.error && <span className="alerts-clamp mt-0.5 block text-xs text-red-600">{d.error}</span>}
                        <span className="mt-0.5 block text-xs text-gray-500">
                          {ago(log.createdAt, now)}
                          {d.facts.length > 0 && <> · {d.facts.join(' · ')}</>}
                        </span>
                      </span>
                      {isNew && <span className="alerts-new"><span className="sr-only">New</span></span>}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}

          <Link to="/audit" onClick={() => setOpen(false)} className="flex items-center justify-center gap-1.5 border-t border-gray-100 px-5 py-3 text-xs font-semibold text-brand-700 hover:underline">
            Open the Activity log<ArrowRight className="h-3.5 w-3.5" aria-hidden />
          </Link>
        </section>
      )}

      <button ref={button} type="button" onClick={toggle} aria-expanded={open} aria-label={label} title={label} className={cn('alerts-btn', playful && 'is-disky', fresh.length > 0 && `is-${mood}`)}>
        {playful ? <Mascot size={62} mood={mood} /> : <Bell className="h-5 w-5" aria-hidden />}
        {/* keyed by the count so the badge pops again each time something new arrives */}
        {fresh.length > 0 && <span key={fresh.length} className="alerts-count" aria-hidden>{fresh.length > 9 ? '9+' : fresh.length}</span>}
      </button>
    </div>
  )
}
