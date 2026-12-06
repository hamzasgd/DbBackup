import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { Response } from 'express';
import { DatabaseType } from '@prisma/client';
import type { Worker } from 'bullmq';
import { prisma } from '../config/database';
import { getRedis, connectRedis } from '../config/redis';
import { AuthRequest } from '../middleware/auth.middleware';
import type { ConnectionConfig } from '../services/engines/base.engine';

process.env.ENCRYPTION_KEY_PRIMARY = process.env.ENCRYPTION_KEY_PRIMARY ?? '3'.repeat(64);

// The migration itself is not run: only what the worker hands to it is checked
const runMigration = vi.fn(async (_src: ConnectionConfig, _dst: ConnectionConfig, _opts: unknown) => ({ rowsMigrated: 0 }));
vi.mock('../services/migrations', () => ({ runMigration: (...a: [ConnectionConfig, ConnectionConfig, unknown]) => runMigration(...a) }));

import { encrypt } from '../services/crypto.service';
import { createMigration } from '../controllers/migration.controller';
import { getMigrationQueue, createMigrationWorker, scrubMigrationJobCredentials } from './migration.queue';

/** Integration (Postgres + Redis): migration jobs keep no connection credentials in Redis. */
describe('migration queue', () => {
  const SECRETS = ['SRC-PASSWORD-7f3a', 'DST-PASSWORD-91c2', 'SSH-KEY-c0ffee', 'TLS-KEY-beef'];
  let userId: string;
  let worker: Worker | null = null;

  beforeEach(async () => {
    await getMigrationQueue().obliterate({ force: true });
    runMigration.mockClear();
    const u = await prisma.user.create({ data: { email: `mq-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`, name: 'M', passwordHash: 'h' } });
    userId = u.id;
  });
  afterEach(async () => {
    await worker?.close();
    worker = null;
    await prisma.migration.deleteMany({ where: { sourceConnection: { userId } } });
  });
  afterAll(async () => {
    await getMigrationQueue().obliterate({ force: true });
    await getMigrationQueue().close();
  });

  const conn = (name: string, password: string) => prisma.connection.create({
    data: {
      userId, name, type: DatabaseType.POSTGRESQL, host: encrypt(`${name}.example.com`), port: 5432, database: encrypt('shop'),
      username: encrypt('u'), password: encrypt(password),
      sshEnabled: true, sshHost: encrypt('bastion.example.com'), sshPort: 22, sshUsername: encrypt('jump'), sshPrivateKey: encrypt('SSH-KEY-c0ffee'),
      sslEnabled: true, sslKey: encrypt('TLS-KEY-beef'),
    },
  });
  const req = (body: object) =>
    ({ user: { userId, email: 'x', role: 'USER' }, body, params: {}, query: {}, ip: '127.0.0.1', headers: {} }) as unknown as AuthRequest;
  async function create(body: object): Promise<string> {
    const r = { json: vi.fn(), status: vi.fn() } as unknown as Response & { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
    r.status.mockReturnValue(r);
    const next = vi.fn();
    await createMigration(req(body), r, next);
    expect(next).not.toHaveBeenCalled();
    return r.json.mock.calls[0][0].data.id as string;
  }
  /** Everything stored under the migrations queue's keys in Redis, as text. */
  async function redisText(): Promise<string> {
    try { getRedis(); } catch { await connectRedis(); }
    const redis = getRedis();
    let text = '';
    for (const key of await redis.keys('bull:migrations:*')) {
      const type = await redis.type(key);
      if (type === 'hash') text += JSON.stringify(await redis.hgetall(key));
      else if (type === 'string') text += await redis.get(key);
      else if (type === 'stream') text += JSON.stringify(await redis.xrange(key, '-', '+'));
    }
    return text;
  }
  async function waitFor(id: string, status: string) {
    for (let i = 0; i < 100; i++) {
      const m = await prisma.migration.findUnique({ where: { id } });
      if (m?.status === status) return m;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`migration ${id} never reached ${status}`);
  }

  it('queues only ids and options; the worker decrypts the connections when it runs', async () => {
    const src = await conn('src', 'SRC-PASSWORD-7f3a');
    const dst = await conn('dst', 'DST-PASSWORD-91c2');
    const id = await create({ sourceConnectionId: src.id, targetConnectionId: dst.id, tables: ['t'], targetOwnsObjects: true });

    const [job] = await getMigrationQueue().getJobs(['waiting']);
    expect(job.data).toEqual({ migrationId: id, tables: ['t'], batchSize: 500, targetOwnsObjects: true });
    const stored = await redisText();
    expect(stored).toContain(id);
    for (const s of SECRETS) expect(stored).not.toContain(s);

    worker = createMigrationWorker();
    await waitFor(id, 'COMPLETED');
    expect(runMigration).toHaveBeenCalledTimes(1);
    const [s, d, opts] = runMigration.mock.calls[0];
    expect([s.host, s.password, s.sshPrivateKey, s.sslKey]).toEqual(['src.example.com', 'SRC-PASSWORD-7f3a', 'SSH-KEY-c0ffee', 'TLS-KEY-beef']);
    expect([d.host, d.password]).toEqual(['dst.example.com', 'DST-PASSWORD-91c2']);
    expect(opts).toMatchObject({ tables: ['t'], targetOwnsObjects: true });
    const after = await redisText();
    for (const sec of SECRETS) expect(after).not.toContain(sec); // nor in the finished job
  });

  it('a job queued before the target was write-protected does not run', async () => {
    const src = await conn('src', 'SRC-PASSWORD-7f3a');
    const dst = await conn('dst', 'DST-PASSWORD-91c2');
    const id = await create({ sourceConnectionId: src.id, targetConnectionId: dst.id });
    await prisma.connection.update({ where: { id: dst.id }, data: { writeProtected: true } });

    worker = createMigrationWorker();
    const m = await waitFor(id, 'FAILED');
    expect(m.error).toMatch(/write-protected/);
    expect(runMigration).not.toHaveBeenCalled();
  });

  it('removes the credentials from jobs queued by earlier versions, in every state', async () => {
    const legacy = (password: string) => ({
      migrationId: password.endsWith('delayed') ? 'legacy-2' : 'legacy-1', tables: ['t'], batchSize: 500,
      sourceConfig: { type: 'POSTGRESQL', host: 'h', port: 5432, username: 'u', password, sshPrivateKey: 'SSH-KEY-c0ffee' },
      targetConfig: { type: 'POSTGRESQL', host: 'h', port: 5432, username: 'u', password: 'DST-PASSWORD-91c2', sslKey: 'TLS-KEY-beef' },
    });
    const queue = getMigrationQueue();
    // added as an earlier version did (the type no longer allows it)
    await queue.add('migration', legacy('SRC-PASSWORD-7f3a') as never);
    await queue.add('migration', legacy('SRC-PASSWORD-7f3a-delayed') as never, { delay: 60_000 });
    expect(await redisText()).toContain('SRC-PASSWORD-7f3a');

    expect(await scrubMigrationJobCredentials(queue)).toBe(2);
    const stored = await redisText();
    for (const s of SECRETS) expect(stored).not.toContain(s);
    const jobs = await queue.getJobs(['waiting', 'delayed']);
    expect(jobs.map((j) => j.data).sort((a, b) => a.migrationId.localeCompare(b.migrationId))).toEqual([
      { migrationId: 'legacy-1', tables: ['t'], batchSize: 500 },
      { migrationId: 'legacy-2', tables: ['t'], batchSize: 500 },
    ]);
    expect(await scrubMigrationJobCredentials(queue)).toBe(0);
  });
});
