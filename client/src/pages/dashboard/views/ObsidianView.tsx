import { Link } from 'react-router-dom'
import { cn, dbTypeLabel, formatBytes, formatDate } from '../../../lib/utils'
import { CountUp, Countdown, IssueText, Tilt } from '../parts'
import {
  describeEvent, lastLabel, nextLabel, reachLabel, shortDate, span, splitBytes, verdict,
  type Overview,
} from '../useOverview'

const RING = 2 * Math.PI * 90

/** A smooth line through one value per day, plus the same shape closed for the fill under it */
function sparkline(values: number[], W: number, H: number) {
  const top = 16, bottom = 18
  const peak = Math.max(0, ...values)
  const y = (v: number) => (peak > 0 ? H - bottom - (v / peak) * (H - top - bottom) : H - bottom)
  const pts = values.map((v, i) => [(i / Math.max(1, values.length - 1)) * W, y(v)] as const)
  let line = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]
    const mx = ((x0 + x1) / 2).toFixed(1)
    line += ` C${mx},${y0.toFixed(1)} ${mx},${y1.toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`
  }
  return { line, area: `${line} L${W},${H} L0,${H}Z`, pts }
}

/** Dark glass: a coverage ring, a live countdown, and one tile per database */
export function ObsidianView({ o }: { o: Overview }) {
  const total = o.coverage.length
  const { fine, wrong } = verdict(o)
  const vol = splitBytes(o.volume30)
  const W = 600, H = 120
  const chart = sparkline(o.daily.map((d) => d.size), W, H)
  const next = o.nextSchedule

  return (
    <div className="ob-grid">
      {/* the verdict */}
      <Tilt className="card ob-tile ob-hero dash-in" max={3}>
        <div className="ob-ring">
          <svg viewBox="0 0 200 200" role="img" aria-label={`${o.safeCount} of ${total} databases are safe`}>
            <defs>
              <linearGradient id="ob-ring" x1="0" x2="1">
                <stop offset="0" stopColor="#7dffcf" /><stop offset="1" stopColor="#3a8cff" />
              </linearGradient>
            </defs>
            <circle cx="100" cy="100" r="90" fill="none" stroke="rgba(255,255,255,.09)" strokeWidth="12" />
            {o.safeCount > 0 && (
              <circle
                className="ob-arc" cx="100" cy="100" r="90" fill="none" stroke="url(#ob-ring)" strokeWidth="12" strokeLinecap="round"
                style={{ '--off': RING * (1 - o.safeCount / total) } as React.CSSProperties}
              />
            )}
          </svg>
          <div className="ob-ring-in">
            <strong><CountUp value={o.safeCount} /><small>/{total}</small></strong>
            <span>databases safe</span>
          </div>
        </div>
        <div className="min-w-0 flex-1 self-stretch py-1">
          <p className="ob-headline">
            {fine}
            {wrong ? <em>{wrong}</em> : o.issues.length === 0 && <em className="is-calm">Nothing needs you.</em>}
          </p>
          {o.issues.length === 0 && (
            <p className="ob-meta">
              {o.backupsLoading ? 'Checking backups…' : o.lastOkOverall ? `Last backup ${span(o.now - new Date(o.lastOkOverall.createdAt).getTime())} ago.` : 'No backups yet.'}
              {o.watched.length > 0 && ` ${o.watched.length} of ${total} watched, all reachable.`}
            </p>
          )}
          {o.issues.slice(0, 4).map((i) => (
            <Link key={i.key} to={i.to} className={cn('ob-issue', i.level === 'amber' && 'is-amber')}>
              <i /><span><IssueText issue={i} /></span>
              {i.detail && <small title={i.detail}>{i.detail}</small>}
            </Link>
          ))}
          {o.issues.length > 4 && <p className="ob-meta">and {o.issues.length - 4} more</p>}
        </div>
      </Tilt>

      {/* next backup */}
      <Tilt className="card ob-tile ob-next dash-in" style={{ animationDelay: '.08s' }}>
        <div>
          <p className="ob-lbl">{o.running.length > 0 ? `${o.running.length} running now · next backup` : 'Next backup'}</p>
          {next?.nextRunAt ? (
            <>
              <p className="ob-clock" title={formatDate(next.nextRunAt)}><Countdown to={next.nextRunAt} /></p>
              <p className="ob-sub">
                {next.connection?.name ?? next.name}{' '}
                <span>· {next.frequency.toLowerCase()}, keeps {next.retentionDays} days · {o.activeSchedules.length} active</span>
              </p>
            </>
          ) : (
            <>
              <p className="ob-clock is-idle">Nothing scheduled</p>
              <p className="ob-sub"><span>Backups only happen when someone runs one. </span><Link to="/schedules" className="underline">Add a schedule</Link></p>
            </>
          )}
        </div>
        {o.nextProgress !== null && (
          <div className="ob-bar" title="How far through the wait since the last run"><i style={{ width: `${(o.nextProgress * 100).toFixed(1)}%` }} /></div>
        )}
      </Tilt>

      <div className="ob-col ob-col-a">
      {/* volume */}
      <Tilt className="card ob-tile ob-vol dash-in" style={{ animationDelay: '.16s' }}>
        <p className="ob-lbl">
          {o.windowCut ? `Backed up, latest ${o.backups.length} backups` : 'Backed up, last 30 days'} · {o.totalBackups} stored
        </p>
        <p className="ob-big">
          <CountUp value={vol.value} decimals={vol.decimals} /><small>{vol.unit}</small>
          {o.successRate !== null && (
            <em className={cn(o.failed30.length > 0 && 'is-bad')}>
              {o.failed30.length > 0 ? `${o.failed30.length} failed · ${o.successRate.toFixed(0)}% clean` : `${o.successRate.toFixed(0)}% clean`}
            </em>
          )}
        </p>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Data backed up per day. Biggest day ${formatBytes(o.peakDay)}.`}>
          <defs>
            <linearGradient id="ob-area" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#3affc0" stopOpacity=".45" /><stop offset="1" stopColor="#3affc0" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={chart.area} fill="url(#ob-area)" />
          <path className="ob-line" d={chart.line} pathLength={1} fill="none" stroke="#7dffcf" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
          {o.daily.map((d, i) => (
            <g key={d.t}>
              <title>{`${shortDate(d.t)}: ${d.ok} completed, ${d.failed} failed${d.size ? `, ${formatBytes(d.size)}` : ''}`}</title>
              <rect x={i * (W / o.daily.length)} y={0} width={W / o.daily.length} height={H} fill="transparent" />
              {d.failed > 0 && <rect x={chart.pts[i][0] - 3} y={H - 7} width={6} height={7} rx={2} fill="#ff6b6b" />}
            </g>
          ))}
        </svg>
      </Tilt>

      {/* storage */}
      <div className="card ob-tile ob-store dash-in" style={{ animationDelay: '.3s' }}>
        <p className="ob-lbl">Storage · alert at {o.threshold}% · <Link to="/settings">manage</Link></p>
        {o.stores.length === 0 && <p className="ob-meta">No storage figures yet. They appear after the first backup is stored.</p>}
        {o.stores.map((s) => {
          const pct = Math.min(100, s.percent)
          return (
            <div key={s.label} className="ob-store-row">
              <div>
                <span>{s.label}</span>
                <span>{s.usedBytes != null ? formatBytes(s.usedBytes) : '?'}{s.totalBytes ? ` of ${formatBytes(s.totalBytes)}` : ''} · {pct.toFixed(0)}%</span>
              </div>
              <div className={cn('ob-bar', pct >= o.threshold ? 'is-hot' : pct > o.threshold - 10 && 'is-warm')}><i style={{ width: `${pct}%` }} /></div>
            </div>
          )
        })}
      </div>
      </div>

      <div className="ob-col ob-col-b">
      {/* one tile per database, problems first */}
      <div className="ob-dbs">
        {o.coverage.slice(0, 6).map((c, i) => {
          const last = lastLabel(c, o)
          return (
            <Tilt key={c.conn.id} className={cn('card ob-db dash-in', c.health === 'bad' && 'is-bad', c.health === 'warn' && 'is-warn')} style={{ animationDelay: `${0.24 + i * 0.07}s` }}>
              <Link to={`/connections/${c.conn.id}/info`}>
                <header><i /><span>{c.conn.name}</span></header>
                <p>{dbTypeLabel(c.conn.type)} · {reachLabel(c)}</p>
                <div className="ob-days" role="img" aria-label="Backups over the last 14 days">
                  {c.strip.map((s, j) => (
                    <b key={j} className={cn(s !== 'ok' && `is-${s}`)} style={{ animationDelay: `${0.4 + j * 0.03}s` }} />
                  ))}
                </div>
                <footer>
                  <span className={cn(last.tone !== 'plain' && `is-${last.tone}`)}>{last.text}</span>
                  <span title={c.nextRun ? formatDate(c.nextRun) : undefined}>{nextLabel(c, o.now)}</span>
                </footer>
              </Link>
            </Tilt>
          )
        })}
        {o.coverage.length > 6 && (
          <p className="ob-lbl col-span-full">
            Showing 6 of {o.coverage.length}, problems first. <Link to="/connections">See the rest</Link>
          </p>
        )}
      </div>

      {/* activity */}
      <div className="card ob-tile ob-feed dash-in" style={{ animationDelay: '.36s' }}>
        <p className="ob-lbl">Recent activity · <Link to="/audit">full log</Link></p>
        {!o.auditLoading && o.events.length === 0 && <p className="ob-meta">Nothing logged yet.</p>}
        <ul>
          {o.events.slice(0, 7).map((e) => {
            const d = describeEvent(e)
            return (
              <li key={e.id} className={cn(d.tone !== 'plain' && `is-${d.tone}`)}>
                <time dateTime={e.createdAt} title={formatDate(e.createdAt)}>{span(o.now - new Date(e.createdAt).getTime())}</time>
                <span>{d.text}{d.subject && <small> · {d.subject}</small>}</span>
              </li>
            )
          })}
        </ul>
      </div>
      </div>
    </div>
  )
}
