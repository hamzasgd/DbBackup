import { describe, it, expect, vi } from 'vitest';

vi.mock('../../config/database', () => ({ prisma: {} }));
vi.mock('../notification.service', () => ({ notify: vi.fn() }));

import { alertPayload, backupDurationReading, backupSizeReading, formatValue, thresholds, withDiskEstimate } from './monitor.service';
import { levelFor } from './evaluate';
import { describeValue, kindsFor } from './registry';
import { reduceSamples } from '../../routes/monitor.routes';

describe('registry', () => {
  it('gives each engine the monitors that fit it', () => {
    expect(kindsFor('MYSQL')).toEqual([
      'CONNECTIONS', 'LONG_QUERIES', 'LOCK_WAITS', 'DEADLOCKS', 'SLOW_QUERIES', 'LATENCY', 'CACHE_MISS', 'REPLICATION_LAG',
      'DB_SIZE_GROWTH', 'OPEN_FILES', 'ACCESS_CONNECTIONS', 'GATEWAY_FAILED_LOGINS', 'GATEWAY_BLOCKED', 'MCP_ACTIVITY',
      'ACCESS_EXPIRY', 'BACKUP_SIZE_CHANGE', 'BACKUP_DURATION',
    ]);
    expect(kindsFor('POSTGRESQL')).toEqual([
      'CONNECTIONS', 'LONG_QUERIES', 'LOCK_WAITS', 'DEADLOCKS', 'PG_IDLE_IN_TX', 'LATENCY', 'CACHE_MISS', 'REPLICATION_LAG',
      'DB_SIZE_GROWTH', 'PG_WRAPAROUND', 'PG_DEAD_TUPLES', 'BACKUP_SIZE_CHANGE', 'BACKUP_DURATION',
    ]);
    expect(kindsFor('REDIS')).toEqual(['CONNECTIONS', 'LATENCY', 'REDIS_MEMORY', 'BACKUP_SIZE_CHANGE', 'BACKUP_DURATION']);
    expect(kindsFor('MONGODB')).toEqual(['CONNECTIONS', 'LATENCY', 'MONGO_CACHE', 'BACKUP_SIZE_CHANGE', 'BACKUP_DURATION']);
  });
  it('says a value in words', () => {
    expect(describeValue('CONNECTIONS', 94, { connected: 142, max: 151 })).toBe('142 of 151 connections (94%)');
    expect(describeValue('LONG_QUERIES', 0, {})).toBe('no statement running');
    expect(describeValue('ACCESS_CONNECTIONS', 100, { accesses: [{ name: 'Ali', open: 5, max: 5 }] })).toBe('"Ali" uses 5 of 5 connections (100%)');
    expect(describeValue('LATENCY', null)).toBe('no reading');
    expect(describeValue('PG_DEAD_TUPLES', 34.5, { tables: [{ table: 'public.orders' }] })).toBe('34.5% dead rows in public.orders');
    expect(describeValue('MONGO_CACHE', 96, { dirtyPercent: 22 })).toBe('cache 96% full, 22% not yet written');
    expect(describeValue('BACKUP_DURATION', 250, { seconds: 4200, usualSeconds: 1200 })).toBe('backup took 250% longer than usual (1 h 10 min, usually 20 min 0 s)');
    expect(describeValue('BACKUP_DURATION', -40, { seconds: 72, usualSeconds: 120 })).toBe('backup 40% faster than usual (1 min 12 s, usually 2 min 0 s)');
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

describe('withDiskEstimate', () => {
  const GB = 1024 ** 3;
  const growth = (sizeGb: number, perDayGb: number) => ({ value: 5, detail: { sizeBytes: sizeGb * GB, bytesPerDay: perDayGb * GB } });
  it('leaves the reading alone without a disk size', () => {
    expect(withDiskEstimate(growth(50, 1), null)).toEqual(growth(50, 1));
  });
  it('says the days left and rates them', () => {
    const far = withDiskEstimate(growth(50, 1), { diskBytes: 100 * GB });
    expect(far.detail!.daysLeft).toBe(50);
    expect(far.floor).toBeUndefined();
    expect(withDiskEstimate(growth(80, 1), { diskBytes: 100 * GB }).floor).toBe('WARNING');
    expect(withDiskEstimate(growth(95, 1), { diskBytes: 100 * GB }).floor).toBe('CRITICAL');
  });
  it('a database that does not grow has no estimate; one bigger than the disk is critical', () => {
    expect(withDiskEstimate(growth(50, 0), { diskBytes: 100 * GB }).detail!.daysLeft).toBeUndefined();
    expect(withDiskEstimate(growth(120, 0), { diskBytes: 100 * GB }).floor).toBe('CRITICAL');
  });
});

describe('describeValue (database health)', () => {
  it('says each in words', () => {
    expect(describeValue('REPLICATION_LAG', 0, { stopped: 'SQL thread No' })).toBe('replication stopped (SQL thread No)');
    expect(describeValue('DB_SIZE_GROWTH', 12.34, { daysLeft: 20.4 })).toBe('grew 12.3% in 24 h, full in about 20 days');
    expect(describeValue('OPEN_FILES', 90, { open: 900, max: 1000 })).toBe('900 of 1000 files open (90%)');
    expect(describeValue('DEADLOCKS', 1)).toBe('1 deadlock since the last check');
  });
});

describe('lower is worse (days left)', () => {
  it('reaches a level at or below its threshold', () => {
    expect(levelFor(10, 3, 1, undefined, 'lower')).toBe('OK');
    expect(levelFor(3, 3, 1, undefined, 'lower')).toBe('WARNING');
    expect(levelFor(0.5, 3, 1, undefined, 'lower')).toBe('CRITICAL');
  });
});

describe('backupSizeReading', () => {
  const b = { id: 'b2', fileName: 'shop_2.sql.gz' };
  const prev = { id: 'b1', fileName: 'shop_1.sql.gz' };
  it('has nothing to compare the first backup with', () => {
    expect(backupSizeReading(100, null, b, null)).toMatchObject({ value: null, error: expect.stringMatching(/First backup/) });
  });
  it('is the share it shrank; twice the size or more is a warning whatever the thresholds', () => {
    expect(backupSizeReading(40, 100, b, prev)).toMatchObject({ value: 60, detail: { previousBytes: 100, previousFileName: 'shop_1.sql.gz' } });
    expect(backupSizeReading(110, 100, b, prev).floor).toBeUndefined();
    const doubled = backupSizeReading(250, 100, b, prev);
    expect(doubled).toMatchObject({ value: -150, floor: 'WARNING' });
  });
  it('says it in words, and alerts with the sizes', () => {
    expect(describeValue('BACKUP_SIZE_CHANGE', 60, { sizeBytes: 400 * 1024 ** 2, previousBytes: 1024 ** 3 })).toBe('backup 60% smaller than the last one (1 GB → 400 MB)');
    expect(describeValue('BACKUP_SIZE_CHANGE', -150, {})).toBe('backup 150% larger than the last one');
    const p = alertPayload('CRITICAL', 'Shop', 'BACKUP_SIZE_CHANGE', backupSizeReading(40, 100, b, prev), { warnAt: 25, critAt: 50 }, new Date());
    expect(p.title).toBe('🔴 Backup 60% smaller than the last one (100 B → 40 B) on Shop');
    expect(p.details).toMatchObject({ Backup: 'shop_2.sql.gz', 'Compared with': 'shop_1.sql.gz' });
  });
});

describe('security monitors in words', () => {
  it('titles alerts with what happened', () => {
    const p = alertPayload('WARNING', 'Shop', 'GATEWAY_FAILED_LOGINS', { value: 12, detail: { byAddress: [{ ip: '203.0.113.9', count: 12 }], byUser: [{ user: 'root', count: 12 }] } }, { warnAt: 10, critAt: 50 }, new Date());
    expect(p.title).toBe('⚠️ 12 failed logins in 15 minutes on Shop');
    expect(p.details).toMatchObject({ 'From addresses': '203.0.113.9 (12)', 'Login names tried': 'root (12)' });
    expect(alertPayload('WARNING', 'Shop', 'ACCESS_EXPIRY', { value: 2.5, detail: { accesses: [{ name: 'Ali', days: 2.5 }] } }, { warnAt: 3, critAt: 1 }, new Date()).title)
      .toBe('⚠️ "Ali" expires in 2.5 days on Shop');
    expect(formatValue(1, 'days')).toBe('1 day');
  });
});

describe('backupDurationReading', () => {
  const b = { id: 'b9', fileName: 'shop_9.sql.gz' };
  it('waits for three earlier backups', () => {
    expect(backupDurationReading(600, [300, 310], b)).toMatchObject({ value: null, error: expect.stringMatching(/3 earlier backups.*\(2 so far\)/) });
  });
  it('is how much longer than the middle of the earlier ones', () => {
    const r = backupDurationReading(1200, [300, 2000, 310, 290, 305], b);
    expect(r).toMatchObject({ value: 293.4, detail: { seconds: 1200, usualSeconds: 305, compared: 5 } });
    expect(r.ceiling).toBeUndefined();
    expect(backupDurationReading(150, [300, 310, 290, 305], b).value).toBe(-50.5); // middle of four: (300 + 305) / 2, rounded to 303 s
  });
  it('is OK whatever the share when it took less than two minutes longer', () => {
    const r = backupDurationReading(40, [10, 10, 12], b);
    expect(r.value).toBe(300);
    expect(r.ceiling).toBe('OK');
  });
});
