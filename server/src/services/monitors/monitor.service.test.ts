import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prisma } from '../../config/database';

vi.mock('../notification.service', () => ({ notify: vi.fn(async () => undefined) }));
vi.mock('../engines/connection-config', () => ({ toEngineConfig: vi.fn(async () => ({ type: 'MYSQL' })) }));
vi.mock('./collectors/mysql', () => ({ collectMySQL: vi.fn() }));

import { notify } from '../notification.service';
import { collectMySQL } from './collectors/mysql';
import { runMonitorChecks, checkConnectionNow } from './monitor.service';
import type { Readings } from './collectors/types';

/** Integration (Postgres): monitors read, rated, stored and told of on the heartbeat tick. The database read is mocked. */
describe('runMonitorChecks', () => {
  let userId = '';
  let connectionId = '';

  const connections = (value: number, extra: Partial<Readings extends Map<unknown, infer R> ? R : never> = {}) =>
    vi.mocked(collectMySQL).mockResolvedValue(new Map([
      ['CONNECTIONS', { value, detail: { connected: value, max: 100 }, ...extra }],
      ['LONG_QUERIES', { value: 0, detail: { running: 0, queries: [] } }],
    ]) as Readings);
  const monitor = (kind: string) => prisma.monitor.findUniqueOrThrow({ where: { connectionId_kind: { connectionId, kind } } });
  const beat = (status: 'UP' | 'DOWN', latencyMs: number | null = 20, ageMs = 0) =>
    prisma.connectionHeartbeat.create({ data: { connectionId, status, latencyMs, checkedAt: new Date(Date.now() - ageMs) } });
  const sent = () => vi.mocked(notify).mock.calls.map(([, p]) => p.event);

  beforeEach(async () => {
    vi.mocked(notify).mockClear();
    vi.mocked(collectMySQL).mockReset();
    userId = (await prisma.user.create({ data: { email: `mon-${Date.now()}-${Math.random()}@example.com`, name: 'M', passwordHash: 'h' } })).id;
    connectionId = (await prisma.connection.create({
      data: { userId, name: 'Shop DB', type: 'MYSQL', host: 'h', port: 3306, username: 'u', password: 'p', database: 'shop', heartbeatEnabled: true },
    })).id;
    await beat('UP', 30);
  });

  it('sets up the monitors that fit the engine, and rates each', async () => {
    connections(10);
    await runMonitorChecks();
    const rows = await prisma.monitor.findMany({ where: { connectionId, kind: { in: ['ACCESS_CONNECTIONS', 'CONNECTIONS', 'LATENCY', 'LONG_QUERIES', 'OPEN_FILES'] } }, orderBy: { kind: 'asc' } });
    expect(rows.map((m) => [m.kind, m.level])).toEqual([
      ['ACCESS_CONNECTIONS', 'NOT_APPLICABLE'],
      ['CONNECTIONS', 'OK'],
      ['LATENCY', 'OK'],
      ['LONG_QUERIES', 'OK'],
      ['OPEN_FILES', 'UNKNOWN'], // the mocked read did not return it
    ]);
    expect(await prisma.monitor.count({ where: { connectionId } })).toBe(11);
    expect((await monitor('LATENCY')).lastValue).toBe(30);
    expect(await prisma.monitorSample.count({ where: { monitor: { connectionId } } })).toBe(10); // not the one that does not apply
    expect(notify).not.toHaveBeenCalled();
  });

  it('tells of a rise at once, holds through one calm check, and tells of the recovery after two', async () => {
    connections(85);
    await runMonitorChecks();
    expect(sent()).toEqual(['MONITOR_WARNING']);
    expect(vi.mocked(notify).mock.calls[0][1].title).toBe('⚠️ Connections in use at 85% on Shop DB');

    connections(97);
    await runMonitorChecks();
    expect(sent()).toEqual(['MONITOR_WARNING', 'MONITOR_CRITICAL']);

    connections(97);
    await runMonitorChecks();
    expect(sent()).toHaveLength(2); // no repeat while it stays critical

    connections(40);
    await runMonitorChecks();
    expect((await monitor('CONNECTIONS')).level).toBe('CRITICAL');
    expect(sent()).toHaveLength(2);

    await runMonitorChecks();
    expect((await monitor('CONNECTIONS')).level).toBe('OK');
    expect(sent()).toEqual(['MONITOR_WARNING', 'MONITOR_CRITICAL', 'MONITOR_RECOVERED']);

    const audits = await prisma.auditLog.findMany({ where: { userId, action: 'MONITOR_LEVEL' }, orderBy: { createdAt: 'asc' } });
    expect(audits.map((a) => (a.details as { to: string }).to)).toEqual(['WARNING', 'CRITICAL', 'OK']);
  });

  it('reminds of a monitor still critical once a day', async () => {
    connections(99);
    await runMonitorChecks();
    await prisma.monitor.update({ where: { id: (await monitor('CONNECTIONS')).id }, data: { lastNotifiedAt: new Date(Date.now() - 25 * 3_600_000) } });
    await runMonitorChecks();
    expect(sent()).toEqual(['MONITOR_CRITICAL', 'MONITOR_CRITICAL']);
    expect(vi.mocked(notify).mock.calls[1][1].title).toMatch(/^🔴 Still critical/);
  });

  it('a refused connection raises it to a warning whatever the share', async () => {
    connections(20, { floor: 'WARNING' });
    await runMonitorChecks();
    expect((await monitor('CONNECTIONS')).level).toBe('WARNING');
  });

  it('skips a connection whose heartbeat is down: its monitors go unknown, quietly', async () => {
    connections(97);
    await runMonitorChecks();
    vi.mocked(notify).mockClear();
    vi.mocked(collectMySQL).mockClear();
    await beat('DOWN', null);
    const summary = await runMonitorChecks();
    expect(summary.skipped).toBe(1);
    expect(collectMySQL).not.toHaveBeenCalled();
    const m = await monitor('CONNECTIONS');
    expect(m.level).toBe('UNKNOWN');
    expect(m.lastError).toMatch(/heartbeat down/);
    expect(notify).not.toHaveBeenCalled();

    // Back up and still critical: not told again
    await beat('UP', 30);
    await runMonitorChecks();
    expect(notify).not.toHaveBeenCalled();
    expect((await monitor('CONNECTIONS')).level).toBe('CRITICAL');
  });

  it('a refused read is UNKNOWN with the privilege it needs', async () => {
    vi.mocked(collectMySQL).mockResolvedValue(new Map([
      ['CONNECTIONS', { value: 10, detail: { connected: 10, max: 100 } }],
      ['LONG_QUERIES', { value: null, error: 'Permission denied: Access denied; you need the PROCESS privilege' }],
    ]) as Readings);
    await runMonitorChecks();
    const m = await monitor('LONG_QUERIES');
    expect(m.level).toBe('UNKNOWN');
    expect(m.lastError).toMatch(/needs PROCESS/);
    expect(notify).not.toHaveBeenCalled();
  });

  it('a database that cannot be read makes its database monitors UNKNOWN, not the others', async () => {
    vi.mocked(collectMySQL).mockRejectedValue(new Error('connect ETIMEDOUT'));
    await runMonitorChecks();
    expect((await monitor('CONNECTIONS')).lastError).toBe('connect ETIMEDOUT');
    expect((await monitor('LATENCY')).level).toBe('OK');
  });

  it('rates response time on the last three successful heartbeats', async () => {
    connections(1);
    await beat('UP', 2500, 1000);
    await beat('UP', 2500, 2000);
    await beat('UP', 9000, 9_000_000); // older than the last three
    await prisma.connectionHeartbeat.deleteMany({ where: { connectionId, latencyMs: 30 } });
    await beat('UP', 1000);
    await runMonitorChecks();
    const m = await monitor('LATENCY');
    expect(m.lastValue).toBe(2000);
    expect(m.level).toBe('CRITICAL');
  });

  it('rates the busiest database access against its limit', async () => {
    connections(1);
    const access = (name: string, max: number) => prisma.dbAccess.create({
      data: {
        userId, connectionId, name, username: `${name}-${Math.random()}`, hashNative: 'x', hashSha2: 'x', database: 'shop',
        tables: [], privileges: ['SELECT'], maxConnections: max, backendUser: 'b', backendHost: '%', backendPassword: 'x',
      },
    });
    const a = await access('ali', 5);
    const b = await access('sara', 10);
    for (let i = 0; i < 4; i++) await prisma.dbAccessSession.create({ data: { accessId: a.id, clientIp: '1.1.1.1' } });
    await prisma.dbAccessSession.create({ data: { accessId: a.id, clientIp: '1.1.1.1', endedAt: new Date() } });
    await prisma.dbAccessSession.create({ data: { accessId: b.id, clientIp: '1.1.1.1' } });
    await runMonitorChecks();
    const m = await monitor('ACCESS_CONNECTIONS');
    expect(m.lastValue).toBe(80);
    expect(m.level).toBe('WARNING');
    expect((m.lastDetail as { accesses: { name: string; open: number }[] }).accesses[0]).toMatchObject({ name: 'ali', open: 4 });
  });

  it('a monitor turned off is not read; Check now reads only the owner\'s connection', async () => {
    connections(97);
    await runMonitorChecks();
    await prisma.monitor.update({ where: { id: (await monitor('CONNECTIONS')).id }, data: { enabled: false } });
    vi.mocked(notify).mockClear();
    connections(10);
    await runMonitorChecks();
    expect((await monitor('CONNECTIONS')).lastValue).toBe(97);

    const other = (await prisma.user.create({ data: { email: `o-${Date.now()}@example.com`, name: 'O', passwordHash: 'h' } })).id;
    expect(await checkConnectionNow(other, connectionId)).toBeNull();
    expect(await checkConnectionNow(userId, connectionId)).toHaveLength(11);
  });

  it('database growth with a disk size set: days left, and a warning under 30 of them', async () => {
    const GB = 1024 ** 3;
    connections(1);
    await runMonitorChecks(); // creates the monitors
    const m = await monitor('DB_SIZE_GROWTH');
    const H = 3_600_000;
    const now = Date.now();
    await prisma.monitor.update({
      where: { id: m.id },
      data: { options: { diskBytes: 100 * GB }, lastDetail: { points: [{ at: now - 25 * H, bytes: 70 * GB }] } },
    });
    vi.mocked(collectMySQL).mockResolvedValue(new Map([
      ['CONNECTIONS', { value: 1, detail: { connected: 1, max: 100 } }],
      ['DB_SIZE_GROWTH', (await import('./collectors/types')).sizeGrowth(75 * GB, { points: [{ at: now - 25 * H, bytes: 70 * GB }] }, now)],
    ]) as Readings);
    await runMonitorChecks();
    const after = await monitor('DB_SIZE_GROWTH');
    const d = after.lastDetail as { daysLeft: number; sizeBytes: number };
    expect(d.sizeBytes).toBe(75 * GB);
    expect(d.daysLeft).toBeGreaterThan(5);
    expect(d.daysLeft).toBeLessThan(6);
    expect(after.level).toBe('CRITICAL'); // under 7 days
    expect(sent()).toContain('MONITOR_CRITICAL');
    expect(vi.mocked(notify).mock.calls.at(-1)![1].details!['Full in']).toMatch(/about 5 days/);
  });
});
