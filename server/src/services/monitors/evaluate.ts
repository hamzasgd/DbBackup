import type { Level } from './registry';

/**
 * How a reading becomes a level, and when a level change is told. Pure functions: everything about time and storage
 * is in monitor.service.ts.
 */

export type Rated = 'OK' | 'WARNING' | 'CRITICAL';

const RANK: Record<Rated, number> = { OK: 0, WARNING: 1, CRITICAL: 2 };

/** Checks in a row below the current level before a monitor goes down to it (a value hovering at a threshold
 *  would otherwise send an alert and a recovery on every tick) */
export const CALM_CHECKS = 2;

export function isRated(l: Level): l is Rated {
  return l === 'OK' || l === 'WARNING' || l === 'CRITICAL';
}

/**
 * The level a value reaches: at or above a threshold, or at or below it for a `lower` kind (days left). `floor`
 * raises it whatever the value (e.g. connections were refused).
 */
export function levelFor(value: number, warnAt: number | null, critAt: number | null, floor?: Rated, direction: 'higher' | 'lower' = 'higher'): Rated {
  const reached = (t: number | null) => t !== null && (direction === 'lower' ? value <= t : value >= t);
  let level: Rated = 'OK';
  if (reached(critAt)) level = 'CRITICAL';
  else if (reached(warnAt)) level = 'WARNING';
  if (floor && RANK[floor] > RANK[level]) level = floor;
  return level;
}

export interface State {
  level: Level;
  calmChecks: number;
}

/**
 * The monitor's level after a check that measured `measured`. Up a level at once; down only after CALM_CHECKS checks
 * in a row below the current one. A check that could not rate (UNKNOWN, NOT_APPLICABLE) is taken as it is.
 */
export function nextState(prev: State, measured: Level): State {
  if (!isRated(measured) || !isRated(prev.level)) return { level: measured, calmChecks: 0 };
  if (RANK[measured] >= RANK[prev.level]) return { level: measured, calmChecks: 0 };
  const calm = prev.calmChecks + 1;
  return calm >= CALM_CHECKS ? { level: measured, calmChecks: 0 } : { level: prev.level, calmChecks: calm };
}

export type Alert = 'WARNING' | 'CRITICAL' | 'RECOVERED' | 'REMINDER' | null;

/**
 * What to tell now that the monitor is at `to`, given the level the last alert told of (`told`, null: none yet, taken
 * as OK). Comparing with what was told rather than with the previous check means a check that could not read
 * (UNKNOWN) in between neither repeats an alert nor swallows a recovery. A monitor still critical is reminded of
 * every `remindMs` (0: never).
 */
export function alertFor(told: Level | null, to: Level, lastNotifiedAt: Date | null, now: Date, remindMs: number): Alert {
  if (!isRated(to)) return null;
  const was: Rated = told && isRated(told) ? told : 'OK';
  if (was === to) {
    if (to === 'CRITICAL' && remindMs > 0 && lastNotifiedAt && now.getTime() - lastNotifiedAt.getTime() >= remindMs) return 'REMINDER';
    return null;
  }
  if (to === 'CRITICAL') return 'CRITICAL';
  if (to === 'WARNING') return 'WARNING';
  return 'RECOVERED';
}

/** The growth of a counter since the last reading; a counter that went down was reset (server restart) */
export function counterDelta(prev: number | null | undefined, now: number): number {
  if (prev === null || prev === undefined || !Number.isFinite(prev)) return 0;
  return now >= prev ? now - prev : now;
}
