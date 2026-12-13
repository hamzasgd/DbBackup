import { useEffect, useRef } from 'react'
import { Link } from 'react-router-dom'
import { playSound } from '../../../lib/sounds'
import { cn, formatBytes, formatDate } from '../../../lib/utils'
import { useAuthStore } from '../../../store/auth.store'
import { Mascot, type Mood } from '../../../components/layout/Mascot'
import { CountUp, Countdown, IssueText } from '../parts'
import {
  ago, capital, countWord, describeEvent, issueSentence, lastLabel, shortDate, span, splitBytes, until,
  type Coverage, type Overview,
} from '../useOverview'

const WAVE = 'M0,7 C25,0 25,14 50,7 S75,0 100,7 125,14 150,7 175,0 200,7 V14 H0Z'
const LIQUID = { ok: '#5fe0b8', warn: '#ffd15c', bad: '#ff8fae' } as const

function greeting(hour: number) {
  return hour < 5 ? 'Up late' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'
}

function jarWord(c: Coverage): string {
  if (c.down) return 'not answering'
  if (c.latest?.status === 'FAILED') return 'backup failed'
  if (c.busy) return 'filling up'
  if (c.overdue) return 'getting stale'
  if (!c.lastOk) return 'still empty'
  // Nothing is overdue, but the newest good backup is old enough that the jar is nearly dry
  if (c.freshness < 0.15) return 'running low'
  return 'all good'
}

/**
 * How Disky feels, and the few words under it that say why. Worst news first:
 * a database that is down outranks a failed backup, which outranks one in flight.
 */
function mascot(o: Overview): { mood: Mood; note: string | null } {
  if (o.downCount > 0) return { mood: 'alarmed', note: o.downCount === 1 ? "One database isn't answering" : `${capital(countWord(o.downCount))} databases aren't answering` }
  if (o.coverage.some((c) => c.latest?.status === 'FAILED')) return { mood: 'dizzy', note: 'Dizzy: a backup failed' }
  if (o.worst === 'red') return { mood: 'alarmed', note: null }
  // A restore rewrites a live database, so it is said before any backup that happens to be running too
  if (o.restoring.length > 0) {
    const r = o.restoring[0]
    const pct = r.stage === 'RESTORING' && r.totalBytes ? Math.min(100, Math.round((r.bytesRead / r.totalBytes) * 100)) : null
    const step = r.status === 'PENDING' ? 'waiting to start'
      : r.stage === 'DOWNLOADING' ? 'fetching the backup'
        : r.stage === 'DECRYPTING' ? 'unlocking the backup'
          : r.stage === 'RESTORING' ? (pct !== null ? `${pct}%` : 'writing it back')
            : 'getting ready'
    return { mood: 'restoring', note: `Restoring ${r.targetName} · ${step}` }
  }
  if (o.running.length > 0) {
    const b = o.running[0]
    const name = b.connection?.name ?? b.dbName
    const more = o.running.length - 1
    return { mood: 'working', note: `Writing ${name}${b.status === 'RUNNING' && b.progress > 0 ? ` · ${Math.round(b.progress)}%` : ''}${more > 0 ? ` and ${countWord(more)} more` : ''}` }
  }
  if (o.worst === 'amber') return { mood: 'worried', note: null }
  if (o.justRestored) return { mood: 'cheering', note: `${o.justRestored.targetName} is restored!` }
  if (o.justFinished) return { mood: 'cheering', note: `Fresh backup of ${o.justFinished.connection?.name ?? o.justFinished.dbName}!` }
  const hour = new Date(o.now).getHours()
  if (hour >= 23 || hour < 6) return { mood: 'sleeping', note: 'Asleep. Nothing needs doing tonight.' }
  return { mood: 'happy', note: null }
}

/** Play a sound when the id changes to a new one while the page is open, never for what was already there */
function useSoundOnNew(id: string | null, sound: 'cheer' | 'boop') {
  const seen = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (seen.current !== undefined && id && id !== seen.current) playSound(sound)
    seen.current = id
  }, [id, sound])
}

const MILESTONES: Record<number, string> = { 7: 'a whole week', 30: 'a whole month', 100: 'one hundred days', 365: 'a whole year' }

/** Soft clay: Disky says how things are, and every database is a jar that empties as its backup ages */
export function PlayfulView({ o }: { o: Overview }) {
  const user = useAuthStore((s) => s.user)
  const total = o.coverage.length
  const safe = o.safeCount
  const top = o.issues[0]
  const vol = splitBytes(o.volume30)
  const next = o.nextSchedule
  const firstName = user?.name?.trim().split(/\s+/)[0]
  const buddy = mascot(o)
  useSoundOnNew(o.justFinished?.id ?? null, 'cheer')
  useSoundOnNew(o.justRestored?.id ?? null, 'cheer')
  useSoundOnNew(o.backups.find((b) => b.status === 'FAILED')?.id ?? null, 'boop')
  const streak = o.streak

  const tucked = safe === total
    ? (total === 1 ? 'Your database is tucked in.' : total === 2 ? 'Both databases are tucked in.' : `All ${countWord(total)} databases are tucked in.`)
    : safe === 0
      ? (total === 1 ? "Your database isn't tucked in yet." : 'No database is tucked in yet.')
      : `${capital(countWord(safe))} ${safe === 1 ? 'database is' : 'databases are'} tucked in.`

  return (
    <div>
      <p className="pf-hello dash-in">
        {greeting(new Date(o.now).getHours())}{firstName ? `, ${firstName}` : ''}. {o.last30.length} backup{o.last30.length === 1 ? '' : 's'} {o.windowCut ? 'on the books' : 'this month'}
      </p>

      <div className="pf-hero">
        <div className="pf-buddy">
          <Mascot size={250} mood={buddy.mood} wave />
          {buddy.note && <p className={cn('pf-mood', `is-${buddy.mood}`)}>{buddy.note}</p>}
        </div>
        <div className="pf-clay pf-say dash-in">
          <p className="pf-say-h">
            {tucked}{' '}
            {top ? <em><IssueText issue={top} />.</em> : <em className="is-calm">Nothing needs you.</em>}
          </p>
          <p className="pf-say-p">
            {top
              ? <>{top.detail ? `${capital(top.detail)}.` : 'Worth a look when you have a minute.'}{o.issues.length > 1 && ` ${capital(countWord(o.issues.length - 1))} more thing${o.issues.length === 2 ? '' : 's'} below.`}</>
              : <>
                  {o.lastOkOverall ? `The newest backup is ${span(o.now - new Date(o.lastOkOverall.createdAt).getTime())} old` : 'No backups yet'}
                  {next?.nextRunAt ? `, and the next one starts ${until(next.nextRunAt, o.now)}.` : ', and nothing is scheduled.'}
                </>}
          </p>
          {top
            ? <Link to={top.to} className="btn btn-primary btn-lg">{top.name ? `Check on ${top.name}` : `Open ${top.action.toLowerCase()}`}</Link>
            : <Link to="/backups" className="btn btn-primary btn-lg">Make a backup now</Link>}
          {o.issues.length > 1 && (
            <div className="pf-chips">
              {o.issues.slice(1, 5).map((i) => (
                <Link key={i.key} to={i.to} title={i.detail} className={cn('pf-chip', i.level === 'amber' && 'is-amber')}>{issueSentence(i)}</Link>
              ))}
            </div>
          )}
        </div>
      </div>

      <p className="pf-note">One jar per database. A jar is full right after a good backup and empties as that backup gets old. While a backup runs, you can watch it pour in.</p>
      <div className="pf-jars">
        {o.coverage.slice(0, 12).map((c, i) => {
          // While a backup is being written the jar shows that backup arriving, not the age of the last one
          const pouring = c.busy
          // A good backup that has gone old still leaves a little at the bottom: the jar is low, not untouched
          const low = !pouring && Boolean(c.lastOk) && c.freshness < 0.15
          const level = pouring ? Math.max(4, Math.round(c.latest?.progress ?? 0)) : low ? Math.max(7, Math.round(c.freshness * 100)) : Math.round(c.freshness * 100)
          const topped = !pouring && o.justFinished?.connectionId === c.conn.id
          const never = !pouring && !c.lastOk
          const face = pouring ? 'wow' : c.health === 'bad' ? 'sad' : never || low ? 'meh' : 'happy'
          const liquid = pouring ? LIQUID.ok : c.health === 'ok' && low ? LIQUID.warn : LIQUID[c.health]
          return (
            <Link
              key={c.conn.id}
              to={`/connections/${c.conn.id}/info`}
              className={cn('pf-clay pf-jar dash-in', `is-${c.health}`, pouring && 'is-pouring', topped && 'is-topped', low && 'is-low')}
              style={{ animationDelay: `${i * 0.07}s` }}
            >
              <span className="pf-lid" aria-hidden />
              <div className="pf-glass" role="img" aria-label={pouring ? `Backup ${level}% written` : never ? 'No backup yet' : `${level}% fresh`}>
                {pouring && <span className="pf-pour" />}
                {/* a jar that never held a backup is truly empty, and has had time to gather a cobweb */}
                {never && <span className="pf-web" />}
                {(pouring || low || c.freshness > 0.01) && (
                  <div className="pf-liq" style={{ '--h': `${level}%`, '--c': liquid } as React.CSSProperties}>
                    <svg viewBox="0 0 200 14" preserveAspectRatio="none" aria-hidden><path d={WAVE} /></svg>
                    <i /><i /><i />
                  </div>
                )}
                {topped && <span className="pf-sparkle"><i /><i /><i /></span>}
                <span className={cn('pf-face', `is-${face}`)} aria-hidden><i /><i /><b /></span>
              </div>
              <b>{c.conn.name}</b>
              <span>{lastLabel(c, o).text}</span>
              <em>{pouring && c.latest && c.latest.progress > 0 ? `filling up · ${level}%` : jarWord(c)}</em>
            </Link>
          )
        })}
      </div>
      {o.coverage.length > 12 && (
        <p className="pf-note mt-4">Showing 12 of {o.coverage.length}, the ones that need you first. <Link to="/connections" className="underline">See them all</Link></p>
      )}

      <div className="pf-stats">
        <div className="pf-clay pf-st dash-in">
          {next?.nextRunAt
            ? <><strong title={formatDate(next.nextRunAt)}><Countdown to={next.nextRunAt} short /></strong><span>until {next.connection?.name ?? next.name} gets its next backup</span></>
            : <><strong>No plans</strong><span>nothing is scheduled. <Link to="/schedules" className="underline">Add a schedule</Link></span></>}
        </div>
        {streak && (
          <div className={cn('pf-clay pf-st dash-in', streak.brokenAt && streak.days === 0 && 'is-hot')} style={{ animationDelay: '.04s' }}>
            {streak.days >= 1 ? (
              <>
                <strong>
                  <i className={cn('pf-flame', streak.days >= 30 && 'is-big')} aria-hidden />
                  <CountUp value={streak.days} />{streak.open && '+'} day{streak.days === 1 ? '' : 's'}
                </strong>
                <span>
                  without a failed backup{streak.open ? ', as far back as this page can see' : streak.brokenAt ? `, ${streak.run} in a row` : '. None has ever failed'}.
                  {MILESTONES[streak.days] && <em className="pf-badge">{MILESTONES[streak.days]}!</em>}
                </span>
              </>
            ) : streak.brokenAt ? (
              <>
                <strong>0 days</strong>
                <span>since a backup failed, {ago(streak.brokenAt, o.now)}. The streak starts over with the next good day.</span>
              </>
            ) : (
              <>
                <strong><CountUp value={streak.run} /> in a row</strong>
                <span>and not one failed backup so far. The day count starts tomorrow.</span>
              </>
            )}
          </div>
        )}
        <div className="pf-clay pf-st dash-in" style={{ animationDelay: '.08s' }}>
          <strong><CountUp value={vol.value} decimals={vol.decimals} /> {vol.unit}</strong>
          <span>safely put away {o.windowCut ? `in the latest ${o.backups.length} backups` : 'in the last 30 days'}</span>
        </div>
        {o.successRate !== null && (
          <div className={cn('pf-clay pf-st dash-in', o.failed30.length > 0 && 'is-hot')} style={{ animationDelay: '.16s' }}>
            <strong><CountUp value={o.successRate} />%</strong>
            <span>{o.failed30.length > 0 ? `of backups went through. ${capital(countWord(o.failed30.length))} didn't.` : `of backups went through, all ${o.finished30} of them`}</span>
          </div>
        )}
        {o.fullestStore && (
          <div className={cn('pf-clay pf-st dash-in', o.fullestStore.percent >= o.threshold && 'is-hot')} style={{ animationDelay: '.24s' }}>
            <strong><CountUp value={Math.min(100, o.fullestStore.percent)} />%</strong>
            <span>of {o.fullestStore.label.toLowerCase()} is full.{o.fullestStore.percent >= o.threshold && ' Time to tidy up.'}</span>
          </div>
        )}
      </div>

      <div className="pf-lower">
        <div className="pf-clay pf-panel dash-in">
          <h2>How much went in each day<small>biggest day {formatBytes(o.peakDay)}</small></h2>
          <div className="pf-bars" role="img" aria-label="Data backed up per day">
            {o.daily.map((d, i) => (
              <i
                key={d.t}
                className={cn(d.failed > 0 ? 'is-failed' : d.size === 0 && 'is-empty')}
                title={`${shortDate(d.t)}: ${d.ok} completed, ${d.failed} failed${d.size ? `, ${formatBytes(d.size)}` : ''}`}
                style={{ height: `${o.peakDay > 0 ? (d.size / o.peakDay) * 100 : 0}%`, animationDelay: `${i * 0.025}s` }}
              />
            ))}
          </div>
          <div className="pf-axis"><span>{shortDate(o.daily[0].t)}</span><span>pink = a backup failed that day</span><span>today</span></div>

          {o.stores.length > 0 && <h2 className="mt-7">Shelf space<small>alert at {o.threshold}% · <Link to="/settings" className="underline">manage</Link></small></h2>}
          {o.stores.map((s) => {
            const pct = Math.min(100, s.percent)
            return (
              <div key={s.label} className={cn('pf-meter', pct >= o.threshold && 'is-hot')}>
                <div><span>{s.label}</span><span>{s.usedBytes != null ? formatBytes(s.usedBytes) : '?'}{s.totalBytes ? ` of ${formatBytes(s.totalBytes)}` : ''} · {pct.toFixed(0)}%</span></div>
                <p><i style={{ width: `${pct}%` }} /></p>
              </div>
            )
          })}
        </div>

        <div className="pf-clay pf-panel dash-in" style={{ animationDelay: '.08s' }}>
          <h2>Lately<small><Link to="/audit" className="underline">full log</Link></small></h2>
          {!o.auditLoading && o.events.length === 0 && <p className="mt-3 text-sm text-gray-500">Nothing has happened yet.</p>}
          <ul className="pf-feed">
            {o.events.slice(0, 8).map((e) => {
              const d = describeEvent(e)
              return (
                <li key={e.id} className={cn(d.tone !== 'plain' && `is-${d.tone}`)}>
                  <i />
                  <span>{d.text}{d.subject && <small> · {d.subject}</small>}</span>
                  <time dateTime={e.createdAt} title={formatDate(e.createdAt)}>{span(o.now - new Date(e.createdAt).getTime())} ago</time>
                </li>
              )
            })}
          </ul>
        </div>
      </div>
    </div>
  )
}
