import type { Connection, Monitor, Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { notify, type NotificationEventType } from '../notification.service';
import { logAudit } from '../audit.service';
import { toEngineConfig } from '../engines/connection-config';
import { MONITORS, describeValue, isMonitorKind, kindsFor, type Level, type MonitorKind, type Unit } from './registry';
import { alertFor, levelFor, nextState, type Alert } from './evaluate';
import { errorText, pct, type PrevDetails, type Reading, type Readings } from './collectors/types';
import { collectMySQL } from './collectors/mysql';
import { collectPostgres } from './collectors/postgres';
import { collectRedis } from './collectors/redis';

/**
 * Runs the monitors (registry.ts) on the heartbeat tick: reads each connection, rates the readings, keeps a history,
 * and tells of a level change through the notification channels.
 */

/** Connections checked at once */
const CONCURRENCY = 5;
const REMIND_MS = Math.max(0, Number(process.env.MONITOR_REMIND_HOURS ?? 24) || 0) * 3_600_000;
const HISTORY_DAYS = Math.max(1, Number(process.env.MONITOR_HISTORY_DAYS ?? 30) || 30);
const PRUNE_EVERY_MS = 3_600_000;
/** Heartbeat checks averaged for LATENCY */
const LATENCY_CHECKS = 3;

let lastPruneAt = 0;

type Conn = Pick<Connection, 'id' | 'userId' | 'name' | 'type'> & Parameters<typeof toEngineConfig>[0];

export interface MonitorRunSummary {
  connections: number;
  skipped: number;
  alerts: number;
}

/** Create the monitors that fit a connection's engine and that it does not have yet, with the registry defaults */
export async function ensureMonitors(conn: Pick<Connection, 'id' | 'userId' | 'type'>): Promise<void> {
  const kinds = kindsFor(conn.type);
  if (!kinds.length) return;
  await prisma.monitor.createMany({
    data: kinds.map((kind) => ({ userId: conn.userId, connectionId: conn.id, kind, enabled: MONITORS[kind].defaultOn })),
    skipDuplicates: true,
  });
}

/** The thresholds in force: the monitor's own, else the registry's */
export function thresholds(m: Pick<Monitor, 'kind' | 'warnAt' | 'critAt'>): { warnAt: number | null; critAt: number | null } {
  const def = isMonitorKind(m.kind) ? MONITORS[m.kind] : null;
  return { warnAt: m.warnAt ?? def?.warnAt ?? null, critAt: m.critAt ?? def?.critAt ?? null };
}

export async function runMonitorChecks(): Promise<MonitorRunSummary> {
  const conns = await prisma.connection.findMany({ where: { heartbeatEnabled: true } });
  const summary: MonitorRunSummary = { connections: 0, skipped: 0, alerts: 0 };
  let next = 0;
  const worker = async () => {
    while (next < conns.length) {
      const conn = conns[next++];
      try {
        const r = await checkConnection(conn, { skipIfDown: true });
        if (r.skipped) summary.skipped++;
        else summary.connections++;
        summary.alerts += r.alerts;
      } catch (e) {
        logger.warn(`Monitor check failed for connection ${conn.id}: ${errorText(e)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, conns.length) }, worker));

  if (Date.now() - lastPruneAt >= PRUNE_EVERY_MS) {
    lastPruneAt = Date.now();
    await prisma.monitorSample
      .deleteMany({ where: { at: { lt: new Date(Date.now() - HISTORY_DAYS * 86_400_000) } } })
      .catch((e) => logger.warn('Monitor history prune failed:', e));
  }
  return summary;
}

/** "Check now": the connection's monitors, read at once whatever its heartbeat says. Null if not the user's. */
export async function checkConnectionNow(userId: string, connectionId: string) {
  const conn = await prisma.connection.findFirst({ where: { id: connectionId, userId } });
  if (!conn) return null;
  await checkConnection(conn, { skipIfDown: false });
  return prisma.monitor.findMany({ where: { connectionId } });
}

export async function checkConnection(conn: Conn, opts: { skipIfDown: boolean }): Promise<{ skipped: boolean; alerts: number }> {
  await ensureMonitors(conn);
  const monitors = await prisma.monitor.findMany({ where: { connectionId: conn.id, enabled: true } });
  const known = monitors.filter((m) => isMonitorKind(m.kind) && MONITORS[m.kind as MonitorKind].engines.includes(conn.type));
  if (!known.length) return { skipped: false, alerts: 0 };

  const beats = await prisma.connectionHeartbeat.findMany({
    where: { connectionId: conn.id },
    orderBy: { checkedAt: 'desc' },
    take: 10,
    select: { status: true, latencyMs: true },
  });

  const now = new Date();
  // Unreachable: the heartbeat already tells of it, so the monitors only go UNKNOWN, quietly
  if (opts.skipIfDown && beats[0]?.status === 'DOWN') {
    await prisma.monitor.updateMany({
      where: { id: { in: known.map((m) => m.id) }, level: { not: 'UNKNOWN' } },
      data: { levelSince: now },
    });
    await prisma.monitor.updateMany({
      where: { id: { in: known.map((m) => m.id) } },
      data: { level: 'UNKNOWN', calmChecks: 0, lastError: 'The database is unreachable (heartbeat down)', lastCheckedAt: now },
    });
    return { skipped: true, alerts: 0 };
  }

  const readings = await collect(conn, known, beats);
  let alerts = 0;
  for (const m of known) {
    const reading = readings.get(m.kind as MonitorKind) ?? { value: null, error: 'Not read' };
    if (await applyReading(conn, m, reading, now)) alerts++;
  }
  return { skipped: false, alerts };
}

/** Read every monitor of one connection: the database ones in one session, the rest from DbBackup's tables */
async function collect(conn: Conn, monitors: Monitor[], beats: { status: string; latencyMs: number | null }[]): Promise<Readings> {
  const out: Readings = new Map();
  const kinds = monitors.map((m) => m.kind as MonitorKind);
  const dbKinds = kinds.filter((k) => MONITORS[k].source === 'db');

  if (dbKinds.length) {
    const prev: PrevDetails = {};
    for (const m of monitors) prev[m.kind as MonitorKind] = m.lastDetail as Record<string, unknown> | null;
    try {
      const config = await toEngineConfig(conn);
      let read: Readings;
      switch (conn.type) {
        case 'MYSQL':
        case 'MARIADB': read = await collectMySQL(config, dbKinds, prev); break;
        case 'POSTGRESQL': read = await collectPostgres(config, dbKinds, prev); break;
        case 'REDIS': read = await collectRedis(config, dbKinds, prev); break;
        default: read = new Map();
      }
      for (const [k, r] of read) out.set(k, r);
    } catch (e) {
      const error = errorText(e);
      for (const k of dbKinds) out.set(k, { value: null, error });
    }
  }

  if (kinds.includes('LATENCY')) {
    const ups = beats.filter((b) => b.status === 'UP' && b.latencyMs !== null).slice(0, LATENCY_CHECKS);
    out.set('LATENCY', ups.length
      ? { value: Math.round(ups.reduce((a, b) => a + (b.latencyMs as number), 0) / ups.length), detail: { checks: ups.map((b) => b.latencyMs) } }
      : { value: null, error: 'No successful heartbeat yet' });
  }

  if (kinds.includes('ACCESS_CONNECTIONS')) out.set('ACCESS_CONNECTIONS', await accessReading(conn.id));
  return out;
}

/** The busiest database access of a connection, as open gateway sessions against its limit */
export async function accessReading(connectionId: string): Promise<Reading> {
  const accesses = await prisma.dbAccess.findMany({
    where: { connectionId, enabled: true },
    select: { id: true, name: true, maxConnections: true, _count: { select: { sessions: { where: { endedAt: null } } } } },
  });
  if (!accesses.length) return { value: null, notApplicable: true };
  const rows = accesses
    .map((a) => ({ id: a.id, name: a.name, open: a._count.sessions, max: a.maxConnections, percent: pct(a._count.sessions, a.maxConnections) }))
    .sort((a, b) => b.percent - a.percent);
  return { value: rows[0].percent, detail: { accesses: rows.slice(0, 5) } };
}

/** Days until full at which database growth is a warning, and critical */
export const DISK_DAYS_WARN = 30;
export const DISK_DAYS_CRIT = 7;

/**
 * Database growth with the disk size set (options.diskBytes): the days left at the growth of the last 24 hours, and
 * a floor from them, whatever the growth in %.
 */
export function withDiskEstimate(reading: Reading, options: unknown): Reading {
  const diskBytes = (options as { diskBytes?: unknown } | null)?.diskBytes;
  const d = reading.detail;
  if (typeof diskBytes !== 'number' || diskBytes <= 0 || !d || typeof d.sizeBytes !== 'number') return reading;
  const free = diskBytes - d.sizeBytes;
  const perDay = typeof d.bytesPerDay === 'number' ? d.bytesPerDay : null;
  const detail = { ...d, diskBytes };
  if (free <= 0) return { ...reading, detail: { ...detail, daysLeft: 0 }, floor: 'CRITICAL' };
  if (reading.value === null || perDay === null || perDay <= 0) return { ...reading, detail };
  const daysLeft = Math.round((free / perDay) * 10) / 10;
  const floor = daysLeft < DISK_DAYS_CRIT ? 'CRITICAL' : daysLeft < DISK_DAYS_WARN ? 'WARNING' : undefined;
  return { ...reading, detail: { ...detail, daysLeft }, floor: floor ?? reading.floor };
}

/** Rate one reading, store it, and tell of it if the level changed. True if an alert was sent. */
async function applyReading(conn: Conn, m: Monitor, raw: Reading, now: Date): Promise<boolean> {
  const kind = m.kind as MonitorKind;
  const reading = kind === 'DB_SIZE_GROWTH' ? withDiskEstimate(raw, m.options) : raw;
  const { warnAt, critAt } = thresholds(m);
  const measured: Level = reading.notApplicable
    ? 'NOT_APPLICABLE'
    : reading.error || reading.value === null
      ? 'UNKNOWN'
      : levelFor(reading.value, warnAt, critAt, reading.floor);
  const state = nextState({ level: m.level as Level, calmChecks: m.calmChecks }, measured);
  const alert = alertFor(m.notifiedLevel as Level | null, state.level, m.lastNotifiedAt, now, REMIND_MS);

  const error = reading.error
    ? (/permission denied/i.test(reading.error) && MONITORS[kind].privilegeHint ? `${reading.error}. ${MONITORS[kind].privilegeHint}` : reading.error)
    : null;

  await prisma.monitor.update({
    where: { id: m.id },
    data: {
      level: state.level,
      calmChecks: state.calmChecks,
      ...(state.level !== m.level ? { levelSince: now } : {}),
      lastValue: reading.value,
      // Keep the previous detail through a failed read: collectors compare counters with it
      ...(reading.detail ? { lastDetail: reading.detail as Prisma.InputJsonValue } : {}),
      lastError: error?.slice(0, 500) ?? null,
      lastCheckedAt: now,
      ...(alert ? { lastNotifiedAt: now, notifiedLevel: state.level } : {}),
    },
  });
  if (!reading.notApplicable) {
    await prisma.monitorSample.create({ data: { monitorId: m.id, at: now, value: reading.value, level: state.level } });
  }
  if (!alert) return false;

  const levelSince = state.level !== m.level ? now : m.levelSince;
  if (alert !== 'REMINDER') {
    await logAudit(conn.userId, 'MONITOR_LEVEL', 'connection', {
      connectionId: conn.id, name: conn.name, monitor: kind, from: m.notifiedLevel ?? 'OK', to: state.level, value: reading.value,
    });
  }
  void notify(conn.userId, alertPayload(alert, conn.name, kind, reading, { warnAt, critAt }, levelSince))
    .catch(() => undefined);
  return true;
}

export function formatValue(value: number | null, unit: Unit): string {
  if (value === null) return '—';
  const v = Math.round(value * 10) / 10;
  return unit === '%' ? `${v}%` : unit === 'count' ? String(v) : `${v} ${unit}`;
}

export function alertPayload(
  alert: Exclude<Alert, null>,
  connName: string,
  kind: MonitorKind,
  reading: Reading,
  t: { warnAt: number | null; critAt: number | null },
  since: Date,
): { event: NotificationEventType; title: string; message: string; details: Record<string, string> } {
  const def = MONITORS[kind];
  const said = describeValue(kind, reading.value, reading.detail);
  const event: NotificationEventType = alert === 'RECOVERED' ? 'MONITOR_RECOVERED' : alert === 'WARNING' ? 'MONITOR_WARNING' : 'MONITOR_CRITICAL';
  const title = alert === 'RECOVERED'
    ? `✅ ${def.label} back to normal on ${connName}`
    : `${alert === 'WARNING' ? '⚠️' : '🔴'} ${alert === 'REMINDER' ? 'Still critical: ' : ''}${def.label} at ${formatValue(reading.value, def.unit)} on ${connName}`;
  const message = alert === 'RECOVERED'
    ? `${def.label} on "${connName}" is back below its warning level: ${said}.`
    : `${def.label} on "${connName}" is ${alert === 'WARNING' ? 'at its warning level' : 'critical'}: ${said}.`;

  const details: Record<string, string> = {
    Connection: connName,
    Monitor: def.label,
    Value: said,
    'Warning at': formatValue(t.warnAt, def.unit),
    'Critical at': formatValue(t.critAt, def.unit),
    Since: since.toISOString(),
  };
  const d = reading.detail ?? {};
  if (Array.isArray(d.topUsers) && d.topUsers.length) {
    details['Top users'] = (d.topUsers as { user: string; count: number }[]).map((u) => `${u.user} (${u.count})`).join(', ');
  }
  if (typeof d.refused === 'number' && d.refused > 0) details['Refused since last check'] = String(d.refused);
  if (Array.isArray(d.queries) && d.queries.length) {
    const q = (d.queries as { user: string | null; seconds: number; query: string }[])[0];
    details[kind === 'LONG_QUERIES' ? 'Longest query' : kind === 'PG_IDLE_IN_TX' ? 'Oldest idle transaction' : 'Waiting'] =
      `${q.seconds} s by ${q.user ?? '?'}: ${q.query.slice(0, 120)}`;
  }
  if (typeof d.stopped === 'string') details.Replication = d.stopped;
  if (typeof d.lastError === 'string') details['Last error'] = d.lastError.slice(0, 200);
  if (typeof d.daysLeft === 'number') details['Full in'] = `about ${Math.max(0, Math.round(d.daysLeft))} days`;
  if (typeof d.evicted === 'number' && d.evicted > 0) details['Keys evicted since last check'] = String(d.evicted);
  return { event, title, message, details };
}
