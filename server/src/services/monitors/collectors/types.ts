import type { MonitorKind } from '../registry';
import type { Rated } from '../evaluate';

/** What a collector read for one monitor */
export interface Reading {
  /** null: nothing to rate (see `error` / `notApplicable`) */
  value: number | null;
  detail?: Record<string, unknown>;
  /** The lowest level this reading may be rated, whatever the value (e.g. connections were refused) */
  floor?: Rated;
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
  if ((err?.errno && DENIED.has(err.errno)) || err?.code === '42501') return `Permission denied: ${msg}`;
  return msg;
}

export function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export const pct = (used: number, max: number): number => (max > 0 ? Math.round((used / max) * 1000) / 10 : 0);
