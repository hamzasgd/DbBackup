import type { MonitorKind } from '../registry';
import type { Rated } from '../evaluate';

/** What a collector read for one monitor */
export interface Reading {
  /** null: nothing to rate (see `error` / `notApplicable`) */
  value: number | null;
  detail?: Record<string, unknown>;
  /** The lowest level this reading may be rated, whatever the value (e.g. connections were refused) */
  floor?: Rated;
  /** The highest level this reading may be rated, whatever the value (e.g. a backup only seconds longer than usual) */
  ceiling?: Rated;
  /** The database refused or failed: the monitor goes UNKNOWN with this message */
  error?: string;
  /** Does not apply to this server (e.g. not a replica): the monitor goes NOT_APPLICABLE */
  notApplicable?: boolean;
}

export type Readings = Map<MonitorKind, Reading>;

/** Each monitor's detail from its last check, for counters that are compared with the previous reading */
export type PrevDetails = Partial<Record<MonitorKind, Record<string, unknown> | null | undefined>>;

/** The longest a collector statement may run */
export const STATEMENT_TIMEOUT_MS = 5000;
/** The longest a collector may take to connect */
export const CONNECT_TIMEOUT_MS = 5000;

/** Error codes for "not allowed": a missing privilege, not a broken database */
const DENIED = new Set([1044, 1142, 1227, 1045]);

export function errorText(e: unknown): string {
  const err = e as { errno?: number; code?: string; message?: string };
  const msg = (err?.message ?? String(e)).slice(0, 300);
  const mongoDenied = (e as { codeName?: string })?.codeName === 'Unauthorized';
  if ((err?.errno && DENIED.has(err.errno)) || err?.code === '42501' || mongoDenied) return `Permission denied: ${msg}`;
  return msg;
}

/** The middle of `tries` timings of `fn` on an already open session, in ms: the database's answer time alone */
export async function roundTrip(fn: () => Promise<unknown>, tries = 3): Promise<Reading> {
  try {
    const checks: number[] = [];
    for (let i = 0; i < tries; i++) {
      const started = performance.now();
      await fn();
      checks.push(Math.round((performance.now() - started) * 10) / 10);
    }
    return { value: [...checks].sort((a, b) => a - b)[checks.length >> 1], detail: { checks } };
  } catch (e) {
    return { value: null, error: errorText(e) };
  }
}

export function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export const pct = (used: number, max: number): number => (max > 0 ? Math.round((used / max) * 1000) / 10 : 0);

const HOUR = 3_600_000;
export interface SizePoint { at: number; bytes: number }

/**
 * Growth over the last 24 hours, from size points kept in the monitor's detail (one an hour, 26 hours back). Until
 * a point 24 hours old exists there is nothing to rate.
 */
export function sizeGrowth(bytes: number, prev: Record<string, unknown> | null | undefined, now: number): Reading {
  const old = Array.isArray(prev?.points) ? (prev!.points as SizePoint[]) : [];
  const points = old.filter((p) => typeof p.at === 'number' && typeof p.bytes === 'number' && now - p.at <= 26 * HOUR && p.at <= now);
  const last = points[points.length - 1];
  if (!last || now - last.at >= HOUR) points.push({ at: now, bytes });
  const base = [...points].reverse().find((p) => now - p.at >= 24 * HOUR);
  if (!base) {
    const since = points[0].at;
    return {
      value: null,
      error: `Measuring: growth is rated once there are 24 hours of readings (${Math.floor((now - since) / HOUR)} h so far)`,
      detail: { sizeBytes: bytes, points },
    };
  }
  const days = (now - base.at) / (24 * HOUR);
  const bytesPerDay = (bytes - base.bytes) / days;
  return {
    value: base.bytes > 0 ? Math.round(((bytes - base.bytes) / base.bytes) * 1000) / 10 : 0,
    detail: { sizeBytes: bytes, sizeBefore: base.bytes, since: new Date(base.at).toISOString(), bytesPerDay: Math.round(bytesPerDay), points },
  };
}

/**
 * Share of reads that went to disk since the last check, from two cumulative counters. Too few reads to judge
 * reads as 0; no previous reading yet is nothing to rate.
 */
export function missRate(reads: number, requests: number, prev: Record<string, unknown> | null | undefined): Reading {
  const pr = toNum(prev?.readsTotal);
  const pq = toNum(prev?.requestsTotal);
  const detail = { readsTotal: reads, requestsTotal: requests };
  if (pr === null || pq === null) return { value: null, error: 'Measuring: rated from the next check', detail };
  const dReads = Math.max(0, reads < pr ? reads : reads - pr);
  const dReq = Math.max(0, requests < pq ? requests : requests - pq);
  const value = dReq < 1000 ? 0 : Math.min(100, Math.round((dReads / dReq) * 1000) / 10);
  return { value, detail: { ...detail, reads: dReads, requests: dReq } };
}
