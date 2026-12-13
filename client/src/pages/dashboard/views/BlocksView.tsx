import { Link } from 'react-router-dom'
import { cn, dbTypeLabel, formatBytes, formatDate } from '../../../lib/utils'
import { CountUp, Countdown, IssueText, Tilt } from '../parts'
import {
  describeEvent, healthWord, issueSentence, lastLabel, nextLabel, shortDate, span, verdict,
  type Overview,
} from '../useOverview'

// Coral and yellow are kept for trouble, so a healthy ticket never wears them
const CALM_TICKETS: { bg: string; ink?: string }[] = [{ bg: '#19d3a2' }, { bg: '#b79cff' }, { bg: '#2b4bff', ink: '#fff' }]

/** Loud flat colour: one huge number, the thing that needs you, and a ticket per database */
export function BlocksView({ o }: { o: Overview }) {
  const total = o.coverage.length
  const top = o.issues[0]
  const { fine } = verdict(o)
  const next = o.nextSchedule
  const figure = `${o.safeCount}/${total}`

  return (
    <div className="bk-grid">
      <Tilt className="bk-blk bk-safe dash-in" max={4}>
        <p className="bk-lbl">Databases safe right now</p>
        <p className={cn('bk-huge', figure.length > 3 && 'is-long')} aria-label={`${o.safeCount} of ${total}`}>
          <CountUp value={o.safeCount} /><sub>/{total}</sub>
        </p>
        <p className="bk-lbl" style={{ fontSize: 16 }}>
          {fine}{' '}
          {o.backupsLoading ? 'Checking backups…' : o.lastOkOverall ? `Last backup ${span(o.now - new Date(o.lastOkOverall.createdAt).getTime())} ago.` : 'No backups yet.'}
        </p>
        {o.successRate !== null && (
          <div className="bk-star">
            <span>{o.successRate.toFixed(0)}%<small>went fine,<br />{o.windowCut ? `latest ${o.backups.length}` : '30 days'}</small></span>
          </div>
        )}
      </Tilt>

      <Tilt className={cn('bk-blk bk-need dash-in', !top ? 'is-calm' : top.level === 'amber' && 'is-amber')} style={{ animationDelay: '.07s' }} max={4}>
        {top ? (
          <>
            <p className="bk-lbl">Needs you{o.issues.length > 1 ? ` · 1 of ${o.issues.length}` : ''}</p>
            <h2><IssueText issue={top} /></h2>
            {top.detail && <p>{top.detail}</p>}
            <Link to={top.to} className="bk-pill">Open {top.action.toLowerCase()}</Link>
            {o.issues.length > 1 && (
              <ul>
                {o.issues.slice(1, 4).map((i) => (
                  <li key={i.key}><Link to={i.to} title={i.detail}>{issueSentence(i)}</Link></li>
                ))}
                {o.issues.length > 4 && <li><span className="block border-t-2 border-[#111] py-[5px]">and {o.issues.length - 4} more</span></li>}
              </ul>
            )}
          </>
        ) : (
          <>
            <p className="bk-lbl">Needs you</p>
            <h2>Nothing. Go have lunch.</h2>
            <p>No database is down, no latest backup failed, nothing is overdue and storage is under its alert level.</p>
            <Link to="/backups" className="bk-pill">Make a backup anyway</Link>
          </>
        )}
        <div className="bk-blob" aria-hidden />
      </Tilt>

      <Tilt className={cn('bk-blk bk-next dash-in', top?.level === 'amber' && 'is-plain')} style={{ animationDelay: '.14s' }} max={4}>
        <p className="bk-lbl">{o.running.length > 0 ? `${o.running.length} running · next in` : 'Next backup in'}</p>
        {next?.nextRunAt ? (
          <>
            <p className={cn('t', new Date(next.nextRunAt).getTime() - o.now > 3600e3 && 'is-long')} title={formatDate(next.nextRunAt)}>
              <Countdown to={next.nextRunAt} short />
            </p>
            <p>{next.connection?.name ?? next.name}</p>
            {o.nextProgress !== null && (
              <div className="bk-wheel" style={{ '--p': `${(o.nextProgress * 100).toFixed(1)}%` } as React.CSSProperties} title="How far through the wait since the last run" />
            )}
          </>
        ) : (
          <>
            <p className="t is-long">never</p>
            <p>Nothing is scheduled. <Link to="/schedules" className="underline decoration-2 underline-offset-2">Add a schedule</Link></p>
          </>
        )}
      </Tilt>

      {o.events.length > 0 && (
        <div className="bk-blk bk-tick dash-in" style={{ animationDelay: '.18s' }}>
          <div>
            {/* the list twice, so the loop has no seam; the copy is hidden from screen readers */}
            {[0, 1].map((copy) => o.events.map((e) => {
              const d = describeEvent(e)
              return (
                <span key={`${copy}-${e.id}`} aria-hidden={copy === 1}>
                  <span className={`is-${d.tone}`}>{d.text}</span>{d.subject && ` ${d.subject}`}
                  <small>{span(o.now - new Date(e.createdAt).getTime())} ago</small>
                </span>
              )
            }))}
          </div>
        </div>
      )}

      <Tilt className="bk-blk bk-chart dash-in" style={{ animationDelay: '.22s' }} max={3}>
        <p className="bk-lbl">
          Data backed up per day, {o.windowCut ? `latest ${o.backups.length} backups` : 'last 30 days'}. Biggest day {formatBytes(o.peakDay)}.
        </p>
        <div className="bk-bars" role="img" aria-label="Data backed up per day">
          {o.daily.map((d, i) => (
            <i
              key={d.t}
              className={cn(d.failed > 0 ? 'is-failed' : d.size === 0 && 'is-empty')}
              title={`${shortDate(d.t)}: ${d.ok} completed, ${d.failed} failed${d.size ? `, ${formatBytes(d.size)}` : ''}`}
              style={{ height: `${o.peakDay > 0 ? (d.size / o.peakDay) * 100 : 0}%`, animationDelay: `${i * 0.025}s` }}
            />
          ))}
        </div>
        <div className="bk-axis"><span>{shortDate(o.daily[0].t)}</span><span>coral = a backup failed that day</span><span>today</span></div>
      </Tilt>

      <Tilt className="bk-blk bk-store dash-in" style={{ animationDelay: '.28s' }} max={3}>
        <p className="bk-lbl">Storage · alert at {o.threshold}% · <Link to="/settings">manage</Link></p>
        {o.stores.length === 0 && <p className="mt-4 text-sm font-bold">No storage figures yet. They appear after the first backup is stored.</p>}
        {o.stores.map((s) => {
          const pct = Math.min(100, s.percent)
          return (
            <div key={s.label} className={cn('bk-meter', pct >= o.threshold && 'is-hot')}>
              <div><span>{s.label}</span><span>{pct.toFixed(0)}%{s.usedBytes != null ? ` · ${formatBytes(s.usedBytes)}` : ''}</span></div>
              <p><i style={{ width: `${pct}%` }} /></p>
            </div>
          )
        })}
      </Tilt>

      <div className="bk-tix">
        {o.coverage.slice(0, 12).map((c, i) => {
          const colour = c.health === 'bad' ? { bg: '#ff5a3c' } : c.health === 'warn' ? { bg: '#ffd23f' } : CALM_TICKETS[i % CALM_TICKETS.length]
          return (
            <Tilt key={c.conn.id} className={cn('bk-blk bk-tk dash-in', `is-${c.health}`)} style={{ animationDelay: `${0.3 + i * 0.06}s` }}>
              <Link to={`/connections/${c.conn.id}/info`}>
                <header style={{ '--tk': colour.bg, '--tk-ink': 'ink' in colour ? colour.ink : '#111' } as React.CSSProperties}>{c.conn.name}</header>
                <div>
                  {dbTypeLabel(c.conn.type)}<br />
                  Last: {lastLabel(c, o).text}<br />
                  Next: {nextLabel(c, o.now)}<br />
                  <em>{healthWord(c)}</em>
                </div>
              </Link>
            </Tilt>
          )
        })}
      </div>
      {o.coverage.length > 12 && (
        <p className="bk-lbl col-span-full">Showing 12 of {o.coverage.length}, problems first. <Link to="/connections">See the rest</Link></p>
      )}
    </div>
  )
}
