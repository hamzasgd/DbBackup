import { describe, it, expect } from 'vitest';
import { alertFor, counterDelta, levelFor, nextState } from './evaluate';

describe('levelFor', () => {
  it('rates at or above each threshold', () => {
    expect(levelFor(79.9, 80, 95)).toBe('OK');
    expect(levelFor(80, 80, 95)).toBe('WARNING');
    expect(levelFor(95, 80, 95)).toBe('CRITICAL');
  });
  it('ignores a threshold that is not set', () => {
    expect(levelFor(1000, null, null)).toBe('OK');
    expect(levelFor(1000, null, 95)).toBe('CRITICAL');
  });
  it('a floor raises the level but never lowers it', () => {
    expect(levelFor(10, 80, 95, 'WARNING')).toBe('WARNING');
    expect(levelFor(99, 80, 95, 'WARNING')).toBe('CRITICAL');
  });
});

describe('nextState (anti-flap)', () => {
  it('goes up at once', () => {
    expect(nextState({ level: 'OK', calmChecks: 0 }, 'CRITICAL')).toEqual({ level: 'CRITICAL', calmChecks: 0 });
  });
  it('goes down only after two calm checks in a row', () => {
    const one = nextState({ level: 'CRITICAL', calmChecks: 0 }, 'OK');
    expect(one).toEqual({ level: 'CRITICAL', calmChecks: 1 });
    expect(nextState(one, 'OK')).toEqual({ level: 'OK', calmChecks: 0 });
  });
  it('a check back at the level starts the count again', () => {
    const one = nextState({ level: 'WARNING', calmChecks: 0 }, 'OK');
    const back = nextState(one, 'WARNING');
    expect(back).toEqual({ level: 'WARNING', calmChecks: 0 });
    expect(nextState(back, 'OK').level).toBe('WARNING');
  });
  it('takes UNKNOWN and NOT_APPLICABLE as they are, and rates at once after them', () => {
    expect(nextState({ level: 'CRITICAL', calmChecks: 0 }, 'UNKNOWN')).toEqual({ level: 'UNKNOWN', calmChecks: 0 });
    expect(nextState({ level: 'UNKNOWN', calmChecks: 0 }, 'OK')).toEqual({ level: 'OK', calmChecks: 0 });
  });
});

describe('alertFor', () => {
  const now = new Date('2026-12-12T12:00:00Z');
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const DAY = 24 * 3_600_000;
  it('tells of each new level, and of a recovery only after a told problem', () => {
    expect(alertFor(null, 'OK', null, now, DAY)).toBeNull();
    expect(alertFor(null, 'WARNING', null, now, DAY)).toBe('WARNING');
    expect(alertFor('WARNING', 'CRITICAL', null, now, DAY)).toBe('CRITICAL');
    expect(alertFor('CRITICAL', 'WARNING', null, now, DAY)).toBe('WARNING');
    expect(alertFor('CRITICAL', 'OK', null, now, DAY)).toBe('RECOVERED');
  });
  it('says nothing for a check that could not read', () => {
    expect(alertFor('CRITICAL', 'UNKNOWN', null, now, DAY)).toBeNull();
    expect(alertFor('OK', 'NOT_APPLICABLE', null, now, DAY)).toBeNull();
  });
  it('compares with what was told, so an unreadable check in between neither repeats nor swallows an alert', () => {
    expect(alertFor('CRITICAL', 'CRITICAL', hoursAgo(1), now, DAY)).toBeNull();
    expect(alertFor('WARNING', 'OK', hoursAgo(1), now, DAY)).toBe('RECOVERED');
  });
  it('reminds of a critical monitor once the interval has passed', () => {
    expect(alertFor('CRITICAL', 'CRITICAL', hoursAgo(23), now, DAY)).toBeNull();
    expect(alertFor('CRITICAL', 'CRITICAL', hoursAgo(24), now, DAY)).toBe('REMINDER');
    expect(alertFor('CRITICAL', 'CRITICAL', hoursAgo(48), now, 0)).toBeNull();
    expect(alertFor('WARNING', 'WARNING', hoursAgo(48), now, DAY)).toBeNull();
  });
});

describe('counterDelta', () => {
  it('is the growth since the last reading', () => expect(counterDelta(10, 15)).toBe(5));
  it('is 0 without a previous reading', () => {
    expect(counterDelta(null, 15)).toBe(0);
    expect(counterDelta(undefined, 15)).toBe(0);
  });
  it('after a restart (counter went down) is the new count', () => expect(counterDelta(500, 3)).toBe(3));
});
