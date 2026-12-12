import { describe, it, expect, vi } from 'vitest';

vi.mock('../../config/database', () => ({ prisma: {} }));
vi.mock('../notification.service', () => ({ notify: vi.fn() }));

import { alertPayload, formatValue, thresholds } from './monitor.service';
import { describeValue, kindsFor } from './registry';
import { reduceSamples } from '../../routes/monitor.routes';

describe('registry', () => {
  it('gives each engine the monitors that fit it', () => {
    expect(kindsFor('MYSQL')).toEqual(['CONNECTIONS', 'LONG_QUERIES', 'LATENCY', 'ACCESS_CONNECTIONS']);
    expect(kindsFor('POSTGRESQL')).toEqual(['CONNECTIONS', 'LONG_QUERIES', 'LATENCY']);
    expect(kindsFor('REDIS')).toEqual(['CONNECTIONS', 'LATENCY']);
    expect(kindsFor('MONGODB')).toEqual(['LATENCY']);
  });
  it('says a value in words', () => {
    expect(describeValue('CONNECTIONS', 94, { connected: 142, max: 151 })).toBe('142 of 151 connections (94%)');
    expect(describeValue('LONG_QUERIES', 0, {})).toBe('no statement running');
    expect(describeValue('ACCESS_CONNECTIONS', 100, { accesses: [{ name: 'Ali', open: 5, max: 5 }] })).toBe('"Ali" uses 5 of 5 connections (100%)');
    expect(describeValue('LATENCY', null)).toBe('no reading');
  });
});

describe('thresholds', () => {
  it('uses its own values, else the defaults', () => {
    expect(thresholds({ kind: 'CONNECTIONS', warnAt: null, critAt: null })).toEqual({ warnAt: 80, critAt: 95 });
    expect(thresholds({ kind: 'CONNECTIONS', warnAt: 70, critAt: null })).toEqual({ warnAt: 70, critAt: 95 });
  });
});

describe('alertPayload', () => {
  const since = new Date('2026-12-12T10:00:00Z');
  const reading = { value: 94, detail: { connected: 142, max: 151, refused: 2, topUsers: [{ user: 'app', count: 120 }] } };
  it('names the monitor, value and connection, with who holds the connections', () => {
    const p = alertPayload('WARNING', 'Shop DB', 'CONNECTIONS', reading, { warnAt: 80, critAt: 95 }, since);
    expect(p.event).toBe('MONITOR_WARNING');
    expect(p.title).toBe('⚠️ Connections in use at 94% on Shop DB');
    expect(p.details).toMatchObject({ Value: '142 of 151 connections (94%)', 'Warning at': '80%', 'Critical at': '95%', 'Top users': 'app (120)', 'Refused since last check': '2' });
  });
  it('sends critical and reminders as MONITOR_CRITICAL, and recoveries as MONITOR_RECOVERED', () => {
    expect(alertPayload('CRITICAL', 'X', 'CONNECTIONS', reading, { warnAt: 80, critAt: 95 }, since).event).toBe('MONITOR_CRITICAL');
    const r = alertPayload('REMINDER', 'X', 'CONNECTIONS', reading, { warnAt: 80, critAt: 95 }, since);
    expect(r.event).toBe('MONITOR_CRITICAL');
    expect(r.title).toMatch(/Still critical/);
    const ok = alertPayload('RECOVERED', 'X', 'LATENCY', { value: 40 }, { warnAt: 500, critAt: 2000 }, since);
    expect(ok.event).toBe('MONITOR_RECOVERED');
    expect(ok.title).toBe('✅ Response time back to normal on X');
  });
  it('formats units', () => {
    expect(formatValue(12.345, 's')).toBe('12.3 s');
    expect(formatValue(null, '%')).toBe('—');
  });
});

describe('reduceSamples', () => {
  const at = (i: number) => new Date(Date.UTC(2026, 11, 12, 0, i));
  it('keeps short histories as they are', () => {
    const s = [{ at: at(0), value: 1, level: 'OK' }, { at: at(1), value: 2, level: 'OK' }];
    expect(reduceSamples(s, 300)).toEqual([
      { at: at(0), value: 1, min: 1, max: 1, level: 'OK' },
      { at: at(1), value: 2, min: 2, max: 2, level: 'OK' },
    ]);
  });
  it('thins long ones to at most the given points, keeping each stretch\'s range and worst level', () => {
    const s = Array.from({ length: 1000 }, (_, i) => ({ at: at(i), value: i === 500 ? 99 : 1, level: i === 500 ? 'CRITICAL' : 'OK' }));
    const out = reduceSamples(s, 300);
    expect(out.length).toBeLessThanOrEqual(300);
    const peak = out.find((p) => p.max === 99)!;
    expect(peak.level).toBe('CRITICAL');
    expect(peak.min).toBe(1);
    expect(out[out.length - 1].at).toEqual(at(999));
  });
  it('handles gaps with no value', () => {
    expect(reduceSamples([{ at: at(0), value: null, level: 'UNKNOWN' }], 300)).toEqual([{ at: at(0), value: null, min: null, max: null, level: 'UNKNOWN' }]);
  });
});
