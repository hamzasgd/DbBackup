import { Router, Response, NextFunction } from 'express';
import type { Monitor, Prisma } from '@prisma/client';
import { authenticate, AuthRequest } from '../middleware/auth.middleware';
import { validate } from '../middleware/validate.middleware';
import { monitorUpdateSchema } from '../middleware/validation.schemas';
import { AppError } from '../middleware/errorHandler';
import { prisma } from '../config/database';
import { logAuditReq } from '../services/audit.service';
import { MONITORS, isMonitorKind, kindsFor, type MonitorKind } from '../services/monitors/registry';
import { checkConnectionNow, ensureMonitors, thresholds } from '../services/monitors/monitor.service';

/** Database monitors: their state, settings and history (services/monitors/) */
const router = Router();
router.use(authenticate);

const LEVEL_ORDER: Record<string, number> = { CRITICAL: 0, WARNING: 1, UNKNOWN: 2, OK: 3, NOT_APPLICABLE: 4 };
const RANGES: Record<string, number> = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 };
const MAX_POINTS = 300;
const SPARK_MS = 12 * 3_600_000;
const CHECK_NOW_EVERY_MS = 30_000;
const lastCheckNow = new Map<string, number>();

/** A monitor as the client shows it: the stored state with the registry's words and the thresholds in force */
export function view(m: Monitor) {
  const def = MONITORS[m.kind as MonitorKind];
  const t = thresholds(m);
  return {
    id: m.id,
    connectionId: m.connectionId,
    kind: m.kind,
    label: def.label,
    description: def.description,
    unit: def.unit,
    source: def.source,
    direction: def.direction ?? 'higher',
    privilegeHint: def.privilegeHint ?? null,
    defaults: { warnAt: def.warnAt, critAt: def.critAt },
    warnAt: t.warnAt,
    critAt: t.critAt,
    custom: m.warnAt !== null || m.critAt !== null,
    enabled: m.enabled,
    level: m.enabled ? m.level : 'OFF',
    levelSince: m.levelSince,
    lastValue: m.lastValue,
    lastDetail: m.lastDetail,
    lastError: m.lastError,
    lastCheckedAt: m.lastCheckedAt,
    options: (m.options ?? {}) as Record<string, unknown>,
  };
}

async function ownedConnection(req: AuthRequest, id: string) {
  const conn = await prisma.connection.findFirst({
    where: { id, userId: req.user!.userId },
    select: { id: true, userId: true, type: true, name: true, heartbeatEnabled: true },
  });
  if (!conn) throw new AppError('Connection not found', 404);
  return conn;
}

/** Recent values per monitor, for the small charts */
async function sparks(ids: string[]): Promise<Map<string, { at: Date; value: number | null }[]>> {
  const rows = ids.length
    ? await prisma.monitorSample.findMany({
      where: { monitorId: { in: ids }, at: { gte: new Date(Date.now() - SPARK_MS) } },
      orderBy: { at: 'asc' },
      select: { monitorId: true, at: true, value: true },
    })
    : [];
  const out = new Map<string, { at: Date; value: number | null }[]>();
  for (const r of rows) {
    const list = out.get(r.monitorId) ?? [];
    list.push({ at: r.at, value: r.value });
    out.set(r.monitorId, list);
  }
  return out;
}

// Every monitor of the account that is on, problems first
router.get('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const rows = await prisma.monitor.findMany({
      where: { userId: req.user!.userId, enabled: true, connectionId: { not: null } },
      include: { connection: { select: { id: true, name: true, type: true, heartbeatEnabled: true } } },
    });
    const known = rows.filter((m) => isMonitorKind(m.kind));
    const spark = await sparks(known.map((m) => m.id));
    const data = known
      .map((m) => ({ ...view(m), connection: m.connection, spark: spark.get(m.id) ?? [] }))
      .sort((a, b) => (LEVEL_ORDER[a.level] ?? 9) - (LEVEL_ORDER[b.level] ?? 9)
        || (a.connection?.name ?? '').localeCompare(b.connection?.name ?? '') || a.label.localeCompare(b.label));
    const counts = { critical: 0, warning: 0, unknown: 0, ok: 0 };
    for (const m of data) {
      if (m.level === 'CRITICAL') counts.critical++;
      else if (m.level === 'WARNING') counts.warning++;
      else if (m.level === 'UNKNOWN') counts.unknown++;
      else if (m.level === 'OK') counts.ok++;
    }
    res.json({ success: true, data: { monitors: data, counts } });
  } catch (err) { next(err); }
});

// One connection's monitors: every kind that fits its engine
router.get('/connection/:connectionId', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const conn = await ownedConnection(req, req.params.connectionId);
    await ensureMonitors(conn);
    const kinds = kindsFor(conn.type);
    const rows = (await prisma.monitor.findMany({ where: { connectionId: conn.id } }))
      .filter((m) => isMonitorKind(m.kind) && kinds.includes(m.kind))
      .sort((a, b) => kinds.indexOf(a.kind as MonitorKind) - kinds.indexOf(b.kind as MonitorKind));
    const spark = await sparks(rows.map((m) => m.id));
    res.json({
      success: true,
      data: {
        heartbeatEnabled: conn.heartbeatEnabled,
        monitors: rows.map((m) => ({ ...view(m), spark: spark.get(m.id) ?? [] })),
      },
    });
  } catch (err) { next(err); }
});

// Turn a monitor on or off, or change its thresholds
router.put('/connection/:connectionId/:kind', validate(monitorUpdateSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const conn = await ownedConnection(req, req.params.connectionId);
    const kind = req.params.kind;
    if (!isMonitorKind(kind) || !kindsFor(conn.type).includes(kind)) throw new AppError('This monitor does not fit this connection', 400);
    await ensureMonitors(conn);
    const current = await prisma.monitor.findUniqueOrThrow({ where: { connectionId_kind: { connectionId: conn.id, kind } } });
    const body = req.body as { enabled?: boolean; warnAt?: number | null; critAt?: number | null; options?: { diskBytes?: number | null } };
    const data: { enabled?: boolean; warnAt?: number | null; critAt?: number | null; level?: string; calmChecks?: number; options?: Prisma.InputJsonValue } = {};
    if (body.enabled !== undefined) data.enabled = body.enabled;
    if (body.warnAt !== undefined) data.warnAt = body.warnAt;
    if (body.critAt !== undefined) data.critAt = body.critAt;
    if (body.options !== undefined) {
      if (body.options.diskBytes !== undefined && kind !== 'DB_SIZE_GROWTH') throw new AppError('Only database growth takes a disk size', 400);
      // Only the known option, by name: nothing from the request becomes a key of its own
      const stored = (current.options ?? {}) as { diskBytes?: unknown };
      const diskBytes = body.options.diskBytes !== undefined ? body.options.diskBytes : stored.diskBytes;
      data.options = (typeof diskBytes === 'number' ? { diskBytes } : {}) as Prisma.InputJsonValue;
    }
    const t = thresholds({ kind, warnAt: data.warnAt !== undefined ? data.warnAt : current.warnAt, critAt: data.critAt !== undefined ? data.critAt : current.critAt });
    if (t.warnAt !== null && t.critAt !== null) {
      if (MONITORS[kind].direction === 'lower' ? t.warnAt < t.critAt : t.warnAt > t.critAt) {
        throw new AppError(MONITORS[kind].direction === 'lower'
          ? 'The warning level must not be below the critical level'
          : 'The warning level must not be above the critical level', 400);
      }
    }
    // A monitor turned back on starts again from nothing, rather than from what it read before it was off
    if (body.enabled === true && !current.enabled) { data.level = 'UNKNOWN'; data.calmChecks = 0; }
    const updated = await prisma.monitor.update({ where: { id: current.id }, data });
    await logAuditReq(req, req.user!.userId, 'MONITOR_UPDATE', 'connection', {
      connectionId: conn.id, name: conn.name, monitor: kind, enabled: updated.enabled, warnAt: updated.warnAt, critAt: updated.critAt, options: updated.options,
    });
    res.json({ success: true, data: view(updated) });
  } catch (err) { next(err); }
});

// A monitor's history, at most MAX_POINTS points (each the last value of its stretch, with its lowest and highest)
router.get('/:id/history', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const m = await prisma.monitor.findFirst({ where: { id: req.params.id, userId: req.user!.userId } });
    if (!m || !isMonitorKind(m.kind)) throw new AppError('Monitor not found', 404);
    const range = typeof req.query.range === 'string' && RANGES[req.query.range] ? req.query.range : '24h';
    const samples = await prisma.monitorSample.findMany({
      where: { monitorId: m.id, at: { gte: new Date(Date.now() - RANGES[range]) } },
      orderBy: { at: 'asc' },
      select: { at: true, value: true, level: true },
    });
    res.json({ success: true, data: { monitor: view(m), range, points: reduceSamples(samples, MAX_POINTS) } });
  } catch (err) { next(err); }
});

// "Check now": read this connection's monitors at once
router.post('/connection/:connectionId/check', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const conn = await ownedConnection(req, req.params.connectionId);
    const last = lastCheckNow.get(conn.id) ?? 0;
    if (Date.now() - last < CHECK_NOW_EVERY_MS) throw new AppError('Checked a moment ago: try again in a few seconds', 429);
    lastCheckNow.set(conn.id, Date.now());
    const rows = await checkConnectionNow(req.user!.userId, conn.id);
    res.json({ success: true, data: (rows ?? []).filter((m) => isMonitorKind(m.kind)).map(view) });
  } catch (err) { next(err); }
});

const WORST: Record<string, number> = { CRITICAL: 3, WARNING: 2, UNKNOWN: 1, OK: 0, NOT_APPLICABLE: 0 };

export interface Point { at: Date; value: number | null; min: number | null; max: number | null; level: string }

/** Thin a history to at most `max` points: each covers a stretch of samples, with its last value, its range and its worst level */
export function reduceSamples(samples: { at: Date; value: number | null; level: string }[], max: number): Point[] {
  const size = Math.max(1, Math.ceil(samples.length / max));
  const out: Point[] = [];
  for (let i = 0; i < samples.length; i += size) {
    const chunk = samples.slice(i, i + size);
    const values = chunk.map((s) => s.value).filter((v): v is number => v !== null);
    const last = chunk[chunk.length - 1];
    out.push({
      at: last.at,
      value: last.value ?? (values.length ? values[values.length - 1] : null),
      min: values.length ? Math.min(...values) : null,
      max: values.length ? Math.max(...values) : null,
      level: chunk.reduce((w, s) => ((WORST[s.level] ?? 0) > (WORST[w] ?? 0) ? s.level : w), chunk[0].level),
    });
  }
  return out;
}

export default router;
