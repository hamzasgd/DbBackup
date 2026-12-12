import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prisma } from '../../config/database';

vi.mock('../notification.service', () => ({ notify: vi.fn(async () => undefined) }));
vi.mock('../engines/connection-config', () => ({ toEngineConfig: vi.fn(async () => ({ type: 'MYSQL' })) }));
vi.mock('./collectors/mysql', () => ({ collectMySQL: vi.fn() }));

import { notify } from '../notification.service';
import { collectMySQL } from './collectors/mysql';
import { runMonitorChecks, checkConnectionNow, checkCompletedBackup, ensureMonitors } from './monitor.service';
import type { Readings } from './collectors/types';

/** Integration (Postgres): monitors read, rated, stored and told of on the heartbeat tick. The database read is mocked. */
describe('runMonitorChecks', () => {
  let userId = '';
  let connectionId = '';

  const connections = (value: number, extra: Partial<Readings extends Map<unknown, infer R> ? R : never> = {}) =>
    vi.mocked(collectMySQL).mockResolvedValue(new Map([
      ['CONNECTIONS', { value, detail: { connected: value, max: 100 }, ...extra }],
      ['LONG_QUERIES', { value: 0, detail: { running: 0, queries: [] } }],
      ['LATENCY', { value: 30, detail: { checks: [31, 30, 29] } }],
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
    expect(await prisma.monitor.count({ where: { connectionId } })).toBe(17);
    expect((await monitor('BACKUP_SIZE_CHANGE')).lastCheckedAt).toBeNull(); // read when a backup completes, not on the tick
    expect((await monitor('GATEWAY_FAILED_LOGINS')).level).toBe('NOT_APPLICABLE'); // no database access yet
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
    expect((await monitor('LATENCY')).lastError).toBe('connect ETIMEDOUT'); // read in the same session now
    expect((await monitor('GATEWAY_BLOCKED')).level).toBe('NOT_APPLICABLE'); // DbBackup's own data still read
  });

  it('rates response time on the database\'s own answer time, not the heartbeat\'s (which counts SSH and login)', async () => {
    await beat('UP', 2500, 1000);
    await beat('UP', 2500, 2000);
    connections(1, {});
    await runMonitorChecks();
    expect(await monitor('LATENCY')).toMatchObject({ lastValue: 30, level: 'OK' });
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
    expect(await checkConnectionNow(userId, connectionId)).toHaveLength(17);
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

  const access = (name: string, extra: Record<string, unknown> = {}) => prisma.dbAccess.create({
    data: {
      userId, connectionId, name, username: `${name}-${Math.random().toString(36).slice(2, 8)}`, hashNative: 'x', hashSha2: 'x', database: 'shop',
      tables: [], privileges: ['SELECT'], maxConnections: 5, backendUser: 'b', backendHost: '%', backendPassword: 'x', ...extra,
    },
  });

  it('counts failed logins, refused statements and AI calls of the connection\'s accesses, and the next expiry', async () => {
    connections(1);
    const ali = await access('ali', { expiresAt: new Date(Date.now() + 2 * 86_400_000) });
    const bot = await access('bot', { mcpEnabled: true });
    await access('old', { expiresAt: new Date(Date.now() - 86_400_000) }); // already expired: not "about to"
    await runMonitorChecks(); // first check: refused statements are counted from here on

    const now = Date.now();
    await prisma.dbGatewayLoginFailure.createMany({
      data: [
        ...Array.from({ length: 11 }, () => ({ username: ali.username, reason: 'wrong password', clientIp: '203.0.113.9', accessId: ali.id, connectionId, userId })),
        { username: ali.username, reason: 'wrong password', clientIp: '203.0.113.9', accessId: ali.id, connectionId, userId, at: new Date(now - 20 * 60_000) },
        { username: 'nobody', reason: 'unknown user', clientIp: '203.0.113.9' },
      ],
    });
    const session = await prisma.dbAccessSession.create({ data: { accessId: ali.id, clientIp: '198.51.100.4' } });
    await prisma.dbAccessQuery.createMany({
      data: [
        { sessionId: session.id, kind: 'BLOCKED', sql: 'DROP TABLE orders' },
        { sessionId: session.id, kind: 'BLOCKED', sql: 'DELETE FROM users' },
        { sessionId: session.id, kind: 'QUERY', sql: 'SELECT 1' },
      ],
    });
    for (let i = 0; i < 12; i++) {
      await prisma.auditLog.create({ data: { userId, action: 'MCP_DB_CALL', resource: 'db_access', details: { id: bot.id, access: 'bot', tool: 'query', ok: i < 4 } } });
    }
    await prisma.auditLog.create({ data: { userId, action: 'MCP_DB_CALL', resource: 'db_access', details: { id: 'another-users-access', ok: true } } });

    await runMonitorChecks();
    const failed = await monitor('GATEWAY_FAILED_LOGINS');
    expect(failed).toMatchObject({ lastValue: 11, level: 'WARNING' }); // not the one 20 minutes ago, not the unknown user
    expect((failed.lastDetail as { byAddress: unknown[] }).byAddress).toEqual([{ ip: '203.0.113.9', count: 11 }]);

    const blocked = await monitor('GATEWAY_BLOCKED');
    expect(blocked.lastValue).toBe(2);
    expect((blocked.lastDetail as { statements: { access: string; sql: string }[] }).statements.map((q) => q.sql).sort()).toEqual(['DELETE FROM users', 'DROP TABLE orders']);

    const mcp = await monitor('MCP_ACTIVITY');
    expect(mcp).toMatchObject({ lastValue: 12, level: 'WARNING' }); // 8 of 12 failed
    expect(mcp.lastDetail).toMatchObject({ calls: 12, failed: 8, accesses: [{ name: 'bot', calls: 12, failed: 8 }] });

    const expiry = await monitor('ACCESS_EXPIRY');
    expect(expiry.level).toBe('WARNING');
    expect(expiry.lastValue).toBeCloseTo(2, 0);
    expect(sent()).toEqual(expect.arrayContaining(['MONITOR_WARNING']));

    // Refused statements are counted once: the next check starts where this one ended
    await runMonitorChecks();
    expect((await monitor('GATEWAY_BLOCKED')).lastValue).toBe(0);
  });

  describe('backup size change', () => {
    const backup = (sizeMb: number, ageMin: number, format = 'COMPRESSED_SQL') => prisma.backup.create({
      data: {
        userId, connectionId, fileName: `shop_${ageMin}.sql.gz`, filePath: '/x', dbType: 'MYSQL', dbName: 'shop', status: 'COMPLETED',
        format: format as never, fileSize: BigInt(sizeMb * 1024 * 1024), createdAt: new Date(Date.now() - ageMin * 60_000),
      },
    });

    it('compares each completed backup with the one before in the same format, and is rated at once', async () => {
      await checkCompletedBackup((await backup(100, 300)).id);
      expect(await monitor('BACKUP_SIZE_CHANGE')).toMatchObject({ level: 'UNKNOWN', lastError: expect.stringMatching(/First backup/) });

      await backup(5, 250, 'PLAIN_SQL'); // another format: not compared
      await checkCompletedBackup((await backup(30, 200)).id);
      const shrunk = await monitor('BACKUP_SIZE_CHANGE');
      expect(shrunk).toMatchObject({ level: 'CRITICAL', lastValue: 70 });
      expect(vi.mocked(notify).mock.calls.at(-1)![1]).toMatchObject({ event: 'MONITOR_CRITICAL', title: '🔴 Backup 70% smaller than the last one (100 MB → 30 MB) on Shop DB' });

      // A normal one: back to OK at once, without waiting for calm checks
      await checkCompletedBackup((await backup(31, 100)).id);
      expect((await monitor('BACKUP_SIZE_CHANGE')).level).toBe('OK');
      expect(sent().at(-1)).toBe('MONITOR_RECOVERED');

      await checkCompletedBackup((await backup(80, 50)).id);
      expect(await monitor('BACKUP_SIZE_CHANGE')).toMatchObject({ level: 'WARNING' }); // more than twice the size

      // The tick leaves it alone
      connections(1);
      await runMonitorChecks();
      expect((await monitor('BACKUP_SIZE_CHANGE')).level).toBe('WARNING');
    });

    it('rates how long a backup took against the middle of the earlier ones, once there are three', async () => {
      const timed = (minutes: number, ageMin: number) => prisma.backup.create({
        data: {
          userId, connectionId, fileName: `shop_t${ageMin}.sql.gz`, filePath: '/x', dbType: 'MYSQL', dbName: 'shop', status: 'COMPLETED',
          format: 'COMPRESSED_SQL', fileSize: BigInt(1024 * 1024), createdAt: new Date(Date.now() - ageMin * 60_000),
          startedAt: new Date(Date.now() - ageMin * 60_000), completedAt: new Date(Date.now() - ageMin * 60_000 + minutes * 60_000),
        },
      });
      await timed(10, 900);
      await timed(12, 800);
      await checkCompletedBackup((await timed(11, 700)).id);
      expect(await monitor('BACKUP_DURATION')).toMatchObject({ level: 'UNKNOWN', lastError: expect.stringMatching(/\(2 so far\)/) });

      await checkCompletedBackup((await timed(45, 600)).id); // the middle of 10, 12 and 11 is 11 minutes
      const slow = await monitor('BACKUP_DURATION');
      expect(slow).toMatchObject({ level: 'CRITICAL', lastValue: 309.1 });
      expect(vi.mocked(notify).mock.calls.at(-1)![1]).toMatchObject({
        event: 'MONITOR_CRITICAL', title: '🔴 Backup took 309% longer than usual (45 min 0 s, usually 11 min 0 s) on Shop DB',
      });

      await checkCompletedBackup((await timed(12, 500)).id);
      expect((await monitor('BACKUP_DURATION')).level).toBe('OK');
      expect(sent().at(-1)).toBe('MONITOR_RECOVERED');
    });

    it('does nothing when turned off, or for a backup that did not complete', async () => {
      await backup(100, 300);
      const b = await backup(10, 200);
      await ensureMonitors({ id: connectionId, userId, type: 'MYSQL' });
      await prisma.monitor.updateMany({ where: { connectionId, kind: 'BACKUP_SIZE_CHANGE' }, data: { enabled: false } });
      await checkCompletedBackup(b.id);
      expect((await monitor('BACKUP_SIZE_CHANGE')).lastCheckedAt).toBeNull();
      await checkCompletedBackup('no-such-backup');
    });
  });
});
