import { useQuery } from '@tanstack/react-query'
import { connectionsApi, type Connection } from '../../services/connections.service'
import { backupsApi, restoreApi, type Backup } from '../../services/backups.service'
import { schedulesApi } from '../../services/schedules.service'
import { storageApi } from '../../services/settings.service'
import { auditApi } from '../../services/audit.service'
import { monitorsApi } from '../../services/monitors.service'
import { useNow } from '../../hooks/useNow'

/*
 * Everything the overview knows, worked out once. The three themes draw this
 * very differently, but they must never disagree about the facts, so none of
 * them computes anything about backups on its own.
 */

/* ───────────────────────────── time helpers ───────────────────────────── */

export const MIN = 60_000
export const HOUR = 60 * MIN
export const DAY = 24 * HOUR
export const STRIP_DAYS = 14
export const CHART_DAYS = 30

export function dayKey(d: Date | number | string): string {
  return new Date(d).toISOString().slice(0, 10)
}

export const shortDate = (d: Date | number | string) => new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

/** "4m", "3h", "2d" */
export function span(ms: number): string {
  const m = Math.floor(Math.abs(ms) / MIN)
  if (m < 1) return '<1m'
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h`
  return `${Math.floor(h / 24)}d`
}

export const ago = (date: string, now: number) => `${span(now - new Date(date).getTime())} ago`
export const until = (date: string, now: number) => {
  const ms = new Date(date).getTime() - now
  return ms <= 0 ? 'due now' : `in ${span(ms)}`
}

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve']
/** Small counts read better as words: "four are safe" */
export const countWord = (n: number) => WORDS[n] ?? String(n)
export const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** 1536 → { value: 1.5, unit: 'KB', decimals: 1 }, for figures that animate */
export function splitBytes(bytes: number): { value: number; unit: string; decimals: number } {
  if (!bytes) return { value: 0, unit: 'B', decimals: 0 }
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / Math.pow(1024, i)
  return { value, unit: units[i], decimals: value >= 100 || i === 0 ? 0 : 1 }
}

/* ───────────────────────────── shapes ───────────────────────────── */

export type Level = 'red' | 'amber'

/** One thing that needs a look. `name` is the part worth emphasising. */
export interface Issue {
  key: string
  level: Level
  lead?: string
  name?: string
  tail: string
  detail?: string
  to: string
  action: string
}
export const issueSentence = (i: Issue) => `${i.lead ?? ''}${i.name ?? ''}${i.tail}`

export type DayState = 'ok' | 'failed' | 'none' | 'unknown'
export type Health = 'ok' | 'warn' | 'bad'

export interface Coverage {
  conn: Connection
  /** Most recent backup of any status, if one is in the loaded page */
  latest: Backup | null
  /** Most recent completed backup, if one is in the loaded page */
  lastOk: Backup | null
  nextRun: string | null
  /** One entry per day, oldest first. 'unknown' is a day before the loaded page starts. */
  strip: DayState[]
  down: boolean
  overdue: boolean
  busy: boolean
  /** bad: unreachable or the latest backup failed. warn: overdue, or nothing to restore from. */
  health: Health
  /** Reachable, latest backup fine, not overdue, and there is a good backup to restore from */
  safe: boolean
  /** 1 right after a good backup, falling to 0 once it is twice as old as the expected interval, or a week old if none is set */
  freshness: number
  rank: number
}

export interface Streak {
  /** Whole days since the last failed backup, or since the oldest finished backup on the page when none failed */
  days: number
  /** Completed backups in a row since that failure */
  run: number
  /** Nothing failed on the loaded page and older backups exist, so the real streak is at least this long */
  open: boolean
  /** When the streak was last broken, if that is on the page */
  brokenAt: string | null
}

export interface DayBucket { t: number; size: number; ok: number; failed: number }
export interface StoreUsage { label: string; usedBytes: number | null; totalBytes: number | null; percent: number }

/* ───────────────────────────── the hook ───────────────────────────── */

export function useOverview() {
  const now = useNow(30_000)

  const { data: connsData, isLoading: connsLoading } = useQuery({ queryKey: ['connections'], queryFn: () => connectionsApi.getAll() })
  const { data: backupsData, isLoading: backupsLoading } = useQuery({
    queryKey: ['backups', 'dash'],
    queryFn: () => backupsApi.getAll({ limit: 100 }),
    refetchInterval: (q) => {
      const list = q.state.data?.data.data.backups ?? []
      return list.some((b) => b.status === 'RUNNING' || b.status === 'PENDING') ? 5000 : 30000
    },
  })
  // Recent restores. Polled gently so the overview notices one that starts, and quickly while one runs.
  const { data: restoresData } = useQuery({
    queryKey: ['restores', 'dash'],
    queryFn: () => restoreApi.list(10),
    refetchInterval: (q) => {
      const list = q.state.data?.data.data.restores ?? []
      return list.some((r) => r.status === 'RUNNING' || r.status === 'PENDING') ? 5000 : 30000
    },
  })
  const { data: schedulesData } = useQuery({ queryKey: ['schedules'], queryFn: () => schedulesApi.getAll() })
  const { data: usageData } = useQuery({ queryKey: ['storage-usage'], queryFn: () => storageApi.usage() })
  const { data: auditData, isLoading: auditLoading } = useQuery({ queryKey: ['audit-logs', 'dash'], queryFn: () => auditApi.getAll({ limit: 8 }) })
  const { data: monitorsData } = useQuery({ queryKey: ['monitors', 'all'], queryFn: () => monitorsApi.list(), refetchInterval: 60_000 })

  const connections = connsData?.data.data ?? []
  const backups = backupsData?.data.data.backups ?? []
  const totalBackups = backupsData?.data.data.total ?? backups.length
  const schedules = schedulesData?.data.data ?? []
  const restores = restoresData?.data.data.restores ?? []
  const usage = usageData?.data.data
  const events = auditData?.data.data.logs ?? []
  const monitorCounts = monitorsData?.data.data.counts
  const monitorTotal = monitorsData?.data.data.monitors.length ?? 0
  const monitorProblems = (monitorCounts?.critical ?? 0) + (monitorCounts?.warning ?? 0)

  // Only the newest 100 backups are loaded. Anything older than the oldest of
  // them is unknown, not absent, and the page must not claim otherwise.
  const truncated = totalBackups > backups.length
  const knownSince = truncated && backups.length
    ? Math.min(...backups.map((b) => new Date(b.createdAt).getTime()))
    : 0

  /* 30-day figures */
  const last30 = backups.filter((b) => new Date(b.createdAt).getTime() >= now - CHART_DAYS * DAY)
  const ok30 = last30.filter((b) => b.status === 'COMPLETED')
  const failed30 = last30.filter((b) => b.status === 'FAILED')
  const finished30 = ok30.length + failed30.length
  const successRate = finished30 > 0 ? (ok30.length / finished30) * 100 : null
  const volume30 = ok30.reduce((sum, b) => sum + (Number(b.fileSize) || 0), 0)
  const windowCut = knownSince > now - CHART_DAYS * DAY
  const running = backups.filter((b) => b.status === 'RUNNING' || b.status === 'PENDING')

  /* one bucket per day for the volume chart, oldest first */
  const buckets = new Map<string, DayBucket>()
  for (let i = CHART_DAYS - 1; i >= 0; i--) {
    const t = now - i * DAY
    buckets.set(dayKey(t), { t, size: 0, ok: 0, failed: 0 })
  }
  for (const b of backups) {
    const bucket = buckets.get(dayKey(b.createdAt))
    if (!bucket) continue
    if (b.status === 'FAILED') bucket.failed += 1
    else if (b.status === 'COMPLETED') {
      bucket.ok += 1
      bucket.size += Number(b.fileSize) || 0
    }
  }
  const daily = [...buckets.values()]
  const peakDay = Math.max(0, ...daily.map((d) => d.size))

  const activeSchedules = schedules.filter((s) => s.isActive)
  const nextSchedule = activeSchedules
    .filter((s) => s.nextRunAt)
    .sort((a, b) => (a.nextRunAt! < b.nextRunAt! ? -1 : 1))[0] ?? null
  // How far through the wait for the next run we are, when the previous run is known
  let nextProgress: number | null = null
  if (nextSchedule?.nextRunAt && nextSchedule.lastRunAt) {
    const from = new Date(nextSchedule.lastRunAt).getTime()
    const to = new Date(nextSchedule.nextRunAt).getTime()
    if (to > from) nextProgress = Math.min(1, Math.max(0, (now - from) / (to - from)))
  }

  /* per-database coverage */
  const coverage: Coverage[] = connections.map((conn) => {
    const mine = backups.filter((b) => b.connectionId === conn.id) // API returns newest first
    const latest = mine[0] ?? null
    const lastOk = mine.find((b) => b.status === 'COMPLETED') ?? null
    const nextRun = activeSchedules
      .filter((s) => s.connectionId === conn.id && s.nextRunAt)
      .map((s) => s.nextRunAt!)
      .sort()[0] ?? null

    const byDay = new Map<string, 'ok' | 'failed'>()
    for (const b of mine) {
      const k = dayKey(b.createdAt)
      if (b.status === 'FAILED') byDay.set(k, 'failed')
      else if (b.status === 'COMPLETED' && !byDay.has(k)) byDay.set(k, 'ok')
    }
    const strip = Array.from({ length: STRIP_DAYS }, (_, i): DayState => {
      const t = now - (STRIP_DAYS - 1 - i) * DAY
      return byDay.get(dayKey(t)) ?? (t < knownSince ? 'unknown' : 'none')
    })

    const down = Boolean(conn.heartbeatEnabled && conn.latestHeartbeat?.status === 'DOWN')
    // Overdue only when it is certain: either the last good backup is too old,
    // or there is none in a window that reaches back further than the deadline.
    const deadline = conn.expectedBackupHours ? now - conn.expectedBackupHours * HOUR : null
    const overdue = deadline !== null && (lastOk ? new Date(lastOk.createdAt).getTime() < deadline : knownSince < deadline)
    const failed = latest?.status === 'FAILED'
    const busy = latest?.status === 'RUNNING' || latest?.status === 'PENDING'
    const health: Health = down || failed ? 'bad' : overdue || !lastOk ? 'warn' : 'ok'
    const freshWindow = conn.expectedBackupHours ? conn.expectedBackupHours * 2 * HOUR : 7 * DAY
    const freshness = lastOk ? Math.max(0, 1 - (now - new Date(lastOk.createdAt).getTime()) / freshWindow) : 0
    const rank = down ? 0 : failed ? 1 : overdue ? 2 : 3
    return { conn, latest, lastOk, nextRun, strip, down, overdue, busy, health, safe: health === 'ok', freshness, rank }
  }).sort((a, b) => a.rank - b.rank || a.conn.name.localeCompare(b.conn.name))

  /* storage, fullest first */
  const threshold = usage?.thresholdPercent ?? 80
  const stores: StoreUsage[] = usage
    ? ([['Your quota', usage.quota], ['Local disk', usage.local], ['Google Drive', usage.gdrive], ['S3 budget', usage.s3]] as const)
        .filter(([, u]) => u?.percent != null)
        .map(([label, u]) => ({ label, usedBytes: u!.usedBytes, totalBytes: u!.totalBytes, percent: u!.percent! }))
    : []
  const fullestStore = [...stores].sort((a, b) => b.percent - a.percent)[0] ?? null

  /* the list of things that need a look */
  const issues: Issue[] = []
  for (const c of coverage) {
    const name = c.conn.name
    if (c.down) {
      issues.push({
        key: `down-${c.conn.id}`, level: 'red', to: '/connections', action: 'Connections',
        name, tail: ' is unreachable',
        detail: c.conn.latestHeartbeat ? `last checked ${ago(c.conn.latestHeartbeat.checkedAt, now)}` : undefined,
      })
    }
    if (c.latest?.status === 'FAILED') {
      issues.push({
        key: `failed-${c.conn.id}`, level: 'red', to: '/backups', action: 'Backups',
        lead: 'The latest backup of ', name, tail: ' failed',
        detail: [ago(c.latest.createdAt, now), c.latest.error].filter(Boolean).join(' · '),
      })
    } else if (c.overdue) {
      issues.push({
        key: `overdue-${c.conn.id}`, level: 'amber', to: '/backups', action: 'Backups',
        name, tail: ' is overdue for a backup',
        detail: `${c.lastOk ? `last good one ${ago(c.lastOk.createdAt, now)}` : 'none on record'} · expected every ${c.conn.expectedBackupHours}h`,
      })
    } else if (!backupsLoading && !c.latest && !c.nextRun && !truncated) {
      issues.push({
        key: `bare-${c.conn.id}`, level: 'amber', to: '/schedules', action: 'Schedules',
        name, tail: ' has never been backed up and has no schedule',
      })
    }
  }
  if (monitorCounts && monitorProblems > 0) {
    const n = monitorCounts.critical || monitorCounts.warning
    issues.push({
      key: 'monitors', level: monitorCounts.critical > 0 ? 'red' : 'amber', to: '/monitors', action: 'Monitors',
      tail: `${n} monitor${n > 1 ? 's' : ''} at ${monitorCounts.critical > 0 ? 'critical' : 'warning'}`,
      detail: monitorCounts.critical > 0 && monitorCounts.warning > 0 ? `and ${monitorCounts.warning} at warning` : undefined,
    })
  }
  for (const s of stores) {
    if (s.percent >= threshold) {
      issues.push({
        key: `store-${s.label}`, level: s.percent >= 100 ? 'red' : 'amber', to: '/settings', action: 'Settings',
        tail: `${s.label} is ${s.percent.toFixed(0)}% full`,
        detail: `alert level is ${threshold}%`,
      })
    }
  }
  issues.sort((a, b) => (a.level === b.level ? 0 : a.level === 'red' ? -1 : 1))
  const worst: Level | null = issues.some((i) => i.level === 'red') ? 'red' : issues.length ? 'amber' : null

  const safeCount = coverage.filter((c) => c.safe).length
  const lastOkOverall = backups.find((b) => b.status === 'COMPLETED') ?? null
  const watched = connections.filter((c) => c.heartbeatEnabled)

  /* how long since a backup last failed, as far back as the loaded page reaches */
  const finished = backups.filter((b) => b.status === 'COMPLETED' || b.status === 'FAILED') // newest first
  const firstFail = finished.findIndex((b) => b.status === 'FAILED')
  const lastFail = firstFail === -1 ? null : finished[firstFail]
  const streak: Streak | null = finished.length === 0 ? null : {
    days: Math.max(0, Math.floor((now - new Date((lastFail ?? finished[finished.length - 1]).createdAt).getTime()) / DAY)),
    run: firstFail === -1 ? finished.length : firstFail,
    open: !lastFail && truncated,
    brokenAt: lastFail?.createdAt ?? null,
  }
  /* restores in flight, and one that has only just finished */
  const restoring = restores.filter((r) => r.status === 'RUNNING' || r.status === 'PENDING')
  const justRestored = restores.find((r) => r.status === 'COMPLETED' && r.completedAt && now - new Date(r.completedAt).getTime() < 2 * MIN) ?? null
  // A good backup that landed in the last couple of minutes: worth a small cheer
  const justFinished = lastOkOverall && now - new Date(lastOkOverall.completedAt ?? lastOkOverall.createdAt).getTime() < 2 * MIN
    ? lastOkOverall
    : null
  const downCount = coverage.filter((c) => c.down).length

  return {
    now,
    connsLoading, backupsLoading, auditLoading,
    connections, backups, totalBackups, events,
    truncated, knownSince, windowCut,
    last30, failed30, finished30, successRate, volume30, running,
    daily, peakDay,
    activeSchedules, nextSchedule, nextProgress,
    coverage, safeCount, watched, downCount, lastOkOverall,
    streak, justFinished, restoring, justRestored,
    stores, fullestStore, threshold,
    monitorCounts, monitorTotal, monitorProblems,
    issues, worst,
  }
}

export type Overview = ReturnType<typeof useOverview>

/** The verdict in two short sentences: what is fine, then what is not */
export function verdict(o: Overview): { fine: string; wrong: string | null } {
  const total = o.coverage.length
  const safe = o.safeCount
  const unsafe = total - safe
  const fine = safe === total
    ? (total === 1 ? 'Your database is safe.' : `All ${countWord(total)} are safe.`)
    : safe === 0
      ? (total === 1 ? 'Your database is not safe.' : 'None are safe yet.')
      : `${capital(countWord(safe))} ${safe === 1 ? 'is' : 'are'} safe.`
  // "Not safe" also covers a database with no good backup yet, which is not always
  // something on the list below, so this says "is not" rather than "needs you"
  const wrong = unsafe > 0 && safe > 0
    ? `${capital(countWord(unsafe))} ${unsafe === 1 ? 'is' : 'are'} not.`
    : unsafe > 0
      ? null
      : o.issues.length > 0
        ? `${capital(countWord(o.issues.length))} thing${o.issues.length === 1 ? '' : 's'} to check.`
        : null
  return { fine, wrong }
}

/** How an audit action reads in a sentence, and whether it is bad news */
export function describeEvent(e: { action: string; details?: Record<string, unknown> | null }) {
  const bad = ['FAILED', 'DENY', 'LOCKOUT', 'BRUTE', 'DOWN'].some((w) => e.action.includes(w))
  const good = !bad && ['COMPLETED', 'VERIFIED', 'RESTORED', '_UP'].some((w) => e.action.includes(w))
  return {
    text: e.action.replaceAll('_', ' ').toLowerCase(),
    subject: typeof e.details?.name === 'string' ? e.details.name : null,
    tone: bad ? 'bad' as const : good ? 'good' as const : 'plain' as const,
  }
}

/* ───────────────────────────── wording shared by every view ───────────────────────────── */

export function reachLabel(c: Coverage): string {
  const hb = c.conn.heartbeatEnabled ? c.conn.latestHeartbeat : null
  if (c.down) return 'unreachable'
  if (hb?.status === 'UP') return hb.latencyMs != null ? `${hb.latencyMs} ms` : 'up'
  return 'not watched'
}

export function lastLabel(c: Coverage, o: Pick<Overview, 'now' | 'truncated' | 'knownSince'>): { text: string; tone: 'bad' | 'warn' | 'plain' } {
  if (c.busy) return { text: 'running now', tone: 'plain' }
  if (c.latest?.status === 'FAILED') return { text: `failed ${ago(c.latest.createdAt, o.now)}`, tone: 'bad' }
  if (c.lastOk) return { text: ago(c.lastOk.createdAt, o.now), tone: c.overdue ? 'warn' : 'plain' }
  return { text: o.truncated ? `none since ${shortDate(o.knownSince)}` : 'never', tone: 'warn' }
}

export const nextLabel = (c: Coverage, now: number) => (c.nextRun ? until(c.nextRun, now) : 'no schedule')

/** One or two words for where a database stands */
export function healthWord(c: Coverage): string {
  if (c.down) return 'down'
  if (c.latest?.status === 'FAILED') return 'backup failed'
  if (c.busy) return 'backing up'
  if (c.overdue) return 'overdue'
  if (!c.lastOk) return 'no backup yet'
  return 'safe'
}
