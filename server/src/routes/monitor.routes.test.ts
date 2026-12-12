import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import express from 'express';
import { AddressInfo } from 'net';
import { prisma } from '../config/database';

// The test names its user in a header instead of a login
vi.mock('../middleware/auth.middleware', () => ({
  authenticate: (req: express.Request & { user?: unknown }, _res: express.Response, next: express.NextFunction) => {
    req.user = { userId: req.headers['x-test-user'], email: 'x@example.com', role: 'USER' };
    next();
  },
}));
vi.mock('../services/notification.service', () => ({ notify: vi.fn(async () => undefined) }));
vi.mock('../services/engines/connection-config', () => ({ toEngineConfig: vi.fn(async () => ({ type: 'MYSQL' })) }));
vi.mock('../services/monitors/collectors/mysql', () => ({
  collectMySQL: vi.fn(async () => new Map([
    ['CONNECTIONS', { value: 50, detail: { connected: 50, max: 100 } }],
    ['LONG_QUERIES', { value: 0, detail: { running: 0, queries: [] } }],
  ])),
}));

import monitorRoutes from './monitor.routes';
import { errorHandler } from '../middleware/errorHandler';

/** Integration (Postgres): /api/monitors */
describe('/api/monitors', () => {
  let server: http.Server;
  let base = '';
  let owner = '';
  let other = '';
  let connectionId = '';

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/monitors', monitorRoutes);
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  beforeEach(async () => {
    owner = (await prisma.user.create({ data: { email: `mr-o-${Date.now()}@example.com`, name: 'O', passwordHash: 'h' } })).id;
    other = (await prisma.user.create({ data: { email: `mr-x-${Date.now()}@example.com`, name: 'X', passwordHash: 'h' } })).id;
    connectionId = (await prisma.connection.create({
      data: { userId: owner, name: 'Shop', type: 'MYSQL', host: 'h', port: 3306, username: 'u', password: 'p', database: 'd', heartbeatEnabled: true },
    })).id;
  });

  const req = async (user: string, method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api/monitors${path}`, {
      method,
      headers: { 'x-test-user': user, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json()) as { success: boolean; data: never; message?: string } };
  };

  it('lists a connection\'s monitors to its owner only', async () => {
    const r = await req(owner, 'GET', `/connection/${connectionId}`);
    expect(r.status).toBe(200);
    const data = r.json.data as { heartbeatEnabled: boolean; monitors: { kind: string; warnAt: number; level: string }[] };
    expect(data.monitors.map((m) => m.kind)).toEqual([
      'CONNECTIONS', 'LONG_QUERIES', 'LOCK_WAITS', 'DEADLOCKS', 'SLOW_QUERIES', 'LATENCY', 'CACHE_MISS', 'REPLICATION_LAG',
      'DB_SIZE_GROWTH', 'OPEN_FILES', 'ACCESS_CONNECTIONS', 'GATEWAY_FAILED_LOGINS', 'GATEWAY_BLOCKED', 'MCP_ACTIVITY',
      'ACCESS_EXPIRY', 'BACKUP_SIZE_CHANGE', 'BACKUP_DURATION',
    ]);
    expect(data.monitors[0]).toMatchObject({ warnAt: 80, level: 'UNKNOWN' });
    expect((await req(other, 'GET', `/connection/${connectionId}`)).status).toBe(404);
  });

  it('changes thresholds, refuses warning above critical, and goes back to defaults with null', async () => {
    expect((await req(other, 'PUT', `/connection/${connectionId}/CONNECTIONS`, { warnAt: 50 })).status).toBe(404);
    const ok = await req(owner, 'PUT', `/connection/${connectionId}/CONNECTIONS`, { warnAt: 60, critAt: 70 });
    expect(ok.status).toBe(200);
    expect(ok.json.data).toMatchObject({ warnAt: 60, critAt: 70, custom: true });
    expect((await req(owner, 'PUT', `/connection/${connectionId}/CONNECTIONS`, { warnAt: 90 })).status).toBe(400);
    expect((await req(owner, 'PUT', `/connection/${connectionId}/CONNECTIONS`, { warnAt: -1 })).status).toBe(400);
    expect((await req(owner, 'PUT', `/connection/${connectionId}/CONNECTIONS`, { level: 'OK' })).status).toBe(400);
    expect((await req(owner, 'PUT', `/connection/${connectionId}/NOPE`, { enabled: false })).status).toBe(400);
    const back = await req(owner, 'PUT', `/connection/${connectionId}/CONNECTIONS`, { warnAt: null, critAt: null });
    expect(back.json.data).toMatchObject({ warnAt: 80, critAt: 95, custom: false });
    expect(await prisma.auditLog.count({ where: { userId: owner, action: 'MONITOR_UPDATE' } })).toBe(2);
  });

  it('for days left, the warning level must not be below the critical one', async () => {
    const r = await req(owner, 'PUT', `/connection/${connectionId}/ACCESS_EXPIRY`, { warnAt: 7, critAt: 2 });
    expect(r.status).toBe(200);
    expect(r.json.data).toMatchObject({ direction: 'lower', warnAt: 7, critAt: 2 });
    const bad = await req(owner, 'PUT', `/connection/${connectionId}/ACCESS_EXPIRY`, { warnAt: 1, critAt: 2 });
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ success: false });
  });

  it('takes a disk size for database growth only, and clears it with null', async () => {
    const set = await req(owner, 'PUT', `/connection/${connectionId}/DB_SIZE_GROWTH`, { options: { diskBytes: 100 * 1024 ** 3 } });
    expect(set.status).toBe(200);
    expect(set.json.data).toMatchObject({ options: { diskBytes: 100 * 1024 ** 3 } });
    expect((await req(owner, 'PUT', `/connection/${connectionId}/CONNECTIONS`, { options: { diskBytes: 5 } })).status).toBe(400);
    expect((await req(owner, 'PUT', `/connection/${connectionId}/DB_SIZE_GROWTH`, { options: { diskBytes: -5 } })).status).toBe(400);
    expect((await req(owner, 'PUT', `/connection/${connectionId}/DB_SIZE_GROWTH`, { options: { other: 1 } })).status).toBe(400);
    const cleared = await req(owner, 'PUT', `/connection/${connectionId}/DB_SIZE_GROWTH`, { options: { diskBytes: null } });
    expect(cleared.json.data).toMatchObject({ options: {} });
  });

  it('Check now reads the monitors, at most once every 30 seconds', async () => {
    const r = await req(owner, 'POST', `/connection/${connectionId}/check`);
    expect(r.status).toBe(200);
    expect((r.json.data as { kind: string; lastValue: number }[]).find((m) => m.kind === 'CONNECTIONS')!.lastValue).toBe(50);
    expect((await req(owner, 'POST', `/connection/${connectionId}/check`)).status).toBe(429);
  });

  it('lists the account\'s monitors with counts, and each one\'s history to its owner only', async () => {
    await req(owner, 'GET', `/connection/${connectionId}`);
    const m = await prisma.monitor.findUniqueOrThrow({ where: { connectionId_kind: { connectionId, kind: 'CONNECTIONS' } } });
    await prisma.monitor.update({ where: { id: m.id }, data: { level: 'CRITICAL' } });
    await prisma.monitorSample.createMany({
      data: [
        { monitorId: m.id, at: new Date(Date.now() - 2 * 86_400_000), value: 10, level: 'OK' },
        { monitorId: m.id, at: new Date(Date.now() - 60_000), value: 97, level: 'CRITICAL' },
      ],
    });
    const list = await req(owner, 'GET', '/');
    const data = list.json.data as { monitors: { kind: string; connection: { name: string } }[]; counts: { critical: number } };
    expect(data.monitors[0]).toMatchObject({ kind: 'CONNECTIONS', connection: { name: 'Shop' } });
    expect(data.counts.critical).toBe(1);
    expect(((await req(other, 'GET', '/')).json.data as { monitors: unknown[] }).monitors).toHaveLength(0);

    const day = await req(owner, 'GET', `/${m.id}/history?range=24h`);
    expect((day.json.data as { points: { value: number }[] }).points.map((p) => p.value)).toEqual([97]);
    const week = await req(owner, 'GET', `/${m.id}/history?range=7d`);
    expect((week.json.data as { points: unknown[] }).points).toHaveLength(2);
    expect((await req(other, 'GET', `/${m.id}/history`)).status).toBe(404);
  });
});
