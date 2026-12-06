import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { DatabaseType, SyncDirection } from '@prisma/client';
import type { Worker } from 'bullmq';
import { prisma } from '../../config/database';

process.env.ENCRYPTION_KEY_PRIMARY = process.env.ENCRYPTION_KEY_PRIMARY ?? '3'.repeat(64);

// The sync itself is not run: only whether the worker gets as far as writing
const executeFullSync = vi.fn(async () => ({ totalRowsSynced: 0, tablesProcessed: 0, validationErrors: 0 }));
const executeIncrementalSync = vi.fn(async () => ({ totalRowsSynced: 0, tablesProcessed: 0, conflictsDetected: 0, conflictsResolved: 0, validationErrors: 0 }));
vi.mock('./handlers/full-sync.handler', () => ({
  executeFullSync: () => executeFullSync(),
  SYNC_PROGRESS_CHANNEL: (id: string) => `sync:progress:${id}`,
}));
vi.mock('./handlers/incremental-sync.handler', () => ({ executeIncrementalSync: () => executeIncrementalSync() }));
vi.mock('../../services/notification.service', () => ({ notify: vi.fn(async () => undefined) }));

import { encrypt } from '../../services/crypto.service';
import { getSyncQueue, addSyncJob, createSyncWorker } from './sync.queue';

/** Integration (Postgres + Redis): sync jobs and write protection. */
describe('sync worker', { timeout: 60_000 }, () => {
  let userId: string;
  let worker: Worker | null = null;

  beforeEach(async () => {
    await getSyncQueue().obliterate({ force: true });
    executeFullSync.mockClear();
    executeIncrementalSync.mockClear();
    userId = (await prisma.user.create({ data: { email: `sq-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`, name: 'S', passwordHash: 'h' } })).id;
  });
  afterEach(async () => {
    await worker?.close();
    worker = null;
  });
  afterAll(async () => {
    await getSyncQueue().obliterate({ force: true });
    await getSyncQueue().close();
  });

  const conn = (name: string, writeProtected = false) => prisma.connection.create({
    data: {
      userId, name, type: DatabaseType.POSTGRESQL, host: encrypt(`${name}.example.com`), port: 5432, database: encrypt('shop'),
      username: encrypt('u'), password: encrypt('p'), writeProtected,
    },
  });
  async function syncConfig(direction: SyncDirection, protect: { source?: boolean; target?: boolean }) {
    const src = await conn('src', protect.source);
    const dst = await conn('dst', protect.target);
    const c = await prisma.syncConfiguration.create({
      data: { userId, name: 'nightly', sourceConnectionId: src.id, targetConnectionId: dst.id, direction, syncState: { create: {} } },
    });
    return c.id;
  }
  /** Runs one job to its end; returns the worker's history row and the job. */
  async function run(configId: string, mode: 'full' | 'incremental') {
    const jobId = await addSyncJob({ configId, mode });
    worker = createSyncWorker();
    for (let i = 0; i < 100; i++) {
      const job = await getSyncQueue().getJob(jobId);
      if (job && (await job.isCompleted() || await job.isFailed())) {
        const history = await prisma.syncHistory.findMany({ where: { syncConfigId: configId } });
        return { history, job, state: await prisma.syncState.findUnique({ where: { syncConfigId: configId } }) };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`sync job ${jobId} never finished`);
  }

  it('a job queued before the target was write-protected does not write, and is not retried', async () => {
    const id = await syncConfig(SyncDirection.UNIDIRECTIONAL, { target: true });
    const { history, job, state } = await run(id, 'full');
    expect(executeFullSync).not.toHaveBeenCalled();
    expect(await job.isFailed()).toBe(true);
    expect(job.attemptsMade).toBe(1);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ status: 'FAILED' });
    expect(history[0].error).toMatch(/"dst" is write-protected/);
    expect(state?.status).toBe('FAILED');
  });

  it('a two-way sync does not write into a write-protected source', async () => {
    const id = await syncConfig(SyncDirection.BIDIRECTIONAL, { source: true });
    const { history } = await run(id, 'incremental');
    expect(executeIncrementalSync).not.toHaveBeenCalled();
    expect(history[0].error).toMatch(/"src" is write-protected/);
  });

  it('a one-way sync may read from a write-protected source', async () => {
    const id = await syncConfig(SyncDirection.UNIDIRECTIONAL, { source: true });
    const { history } = await run(id, 'incremental');
    expect(executeIncrementalSync).toHaveBeenCalledTimes(1);
    expect(history[0]).toMatchObject({ status: 'COMPLETED' });
  });
});
