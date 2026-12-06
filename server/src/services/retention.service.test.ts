import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseType } from '@prisma/client';
import { prisma } from '../config/database';

process.env.ENCRYPTION_KEY_PRIMARY = process.env.ENCRYPTION_KEY_PRIMARY ?? '4'.repeat(64);

// No queue, files or notifications here: only which rows retention removes
vi.mock('../queue/backup.queue', () => ({ addBackupJob: vi.fn(async () => undefined) }));
vi.mock('./storage.service', () => ({ deleteBackupArtifact: vi.fn(async () => undefined) }));
vi.mock('./notification.service', () => ({ notify: vi.fn(async () => undefined) }));

import { encrypt } from './crypto.service';
import { dispatchTool, approveMcpAction, type McpScope } from './mcp.service';
import { enforceRetentionForConnection, previewRetentionFreedBytes, runGlobalRetentionSweep } from './retention.service';

/** Integration (Postgres): which backups keep-last-N retention deletes. */
describe('backup retention', { timeout: 60_000 }, () => {
  let userId: string;
  let connectionId: string;
  const DAY = 86400_000;

  beforeEach(async () => {
    userId = (await prisma.user.create({ data: { email: `ret-${Date.now()}-${Math.random()}@example.com`, name: 'R', passwordHash: 'h' } })).id;
    connectionId = (await prisma.connection.create({
      data: {
        userId, name: 'shop', type: DatabaseType.MYSQL, host: encrypt('db.example.com'), port: 3306,
        database: encrypt('shop'), username: encrypt('u'), password: encrypt('p'),
      },
    })).id;
  });
  afterEach(() => {
    delete process.env.DEFAULT_RETENTION_COUNT;
  });

  const completed = (daysAgo: number, extra: { connectionId?: string | null; userId?: string; fileSize?: number } = {}) =>
    prisma.backup.create({
      data: {
        userId: extra.userId ?? userId,
        connectionId: extra.connectionId === undefined ? connectionId : extra.connectionId,
        fileName: 'f.gz', filePath: '/nonexistent/f.gz', fileSize: BigInt(extra.fileSize ?? 100),
        dbType: DatabaseType.MYSQL, dbName: 'shop', status: 'COMPLETED', format: 'COMPRESSED_SQL',
        createdAt: new Date(Date.now() - daysAgo * DAY),
      },
    });

  async function mcpKey(scopes: McpScope[], approvalRequired = false) {
    const key = await prisma.mcpApiKey.create({
      data: { userId, name: 'agent', keyHash: `h-${Math.random()}`, keyPrefix: 'dbb_', scopes, approvalRequired },
    });
    return { userId, keyId: key.id, keyName: key.name, scopes, approvalRequired };
  }

  /** What the worker does once the backup it was given completes (keep last 2). */
  async function finish(text: string) {
    const { backupId } = JSON.parse(text) as { backupId: string };
    const b = await prisma.backup.findUniqueOrThrow({ where: { id: backupId } });
    const freed = await previewRetentionFreedBytes(connectionId, 0, 2, userId, b.triggeredBy);
    await prisma.backup.update({ where: { id: backupId }, data: { status: 'COMPLETED', fileSize: BigInt(100) } });
    const { freedBytes } = await enforceRetentionForConnection(connectionId, 0, 2, userId);
    expect(freedBytes).toBe(freed);
    return b;
  }

  const remaining = async () =>
    (await prisma.backup.findMany({ where: { userId, connectionId }, orderBy: { createdAt: 'asc' }, select: { id: true } })).map((b) => b.id);

  it('does not let a write-scoped MCP key rotate the owner\'s backups out', async () => {
    const owned = [(await completed(3)).id, (await completed(2)).id];
    const ctx = await mcpKey(['read', 'write']);

    const started: string[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await dispatchTool('trigger_backup', { connectionId }, ctx);
      expect(res.isError).toBe(false);
      const b = await finish(res.text);
      expect(b.triggeredBy).toBe('MCP_KEY');
      started.push(b.id);
    }

    // The owner's two stay; the key's own backups rotate among themselves
    expect(await remaining()).toEqual([...owned, ...started.slice(-2)]);
  });

  it('keeps rotating the owner\'s backups for an admin key and for calls the owner approved', async () => {
    const owned = [(await completed(3)).id, (await completed(2)).id];

    const admin = await dispatchTool('trigger_backup', { connectionId }, await mcpKey(['read', 'write', 'admin']));
    const byAdmin = await finish(admin.text);
    expect(byAdmin.triggeredBy).toBeNull();
    expect(await remaining()).toEqual([owned[1], byAdmin.id]);

    const pending = await dispatchTool('trigger_backup', { connectionId }, await mcpKey(['read', 'write'], true));
    expect(pending.pendingApproval).toBe(true);
    const approved = await finish((await approveMcpAction(userId, pending.approvalId!)).text);
    expect(approved.triggeredBy).toBeNull();
    expect(await remaining()).toEqual([byAdmin.id, approved.id]);
  });

  it('only touches the account\'s own backups detached from deleted connections', async () => {
    const otherUser = (await prisma.user.create({ data: { email: `ret-o-${Date.now()}@example.com`, name: 'O', passwordHash: 'h' } })).id;
    const theirs = [(await completed(5, { connectionId: null, userId: otherUser })).id, (await completed(4, { connectionId: null, userId: otherUser })).id];
    const mine = [(await completed(3, { connectionId: null })).id, (await completed(2, { connectionId: null })).id];
    const detached = async (owner: string) =>
      (await prisma.backup.findMany({ where: { userId: owner, connectionId: null }, orderBy: { createdAt: 'asc' }, select: { id: true } })).map((b) => b.id);

    expect(await previewRetentionFreedBytes(null as unknown as string, 0, 1, userId)).toBe(BigInt(200));
    await enforceRetentionForConnection(null, 0, 1, userId);
    expect(await detached(userId)).toEqual([mine[1]]);
    expect(await detached(otherUser)).toEqual(theirs);

    // The daily sweep applies each account's policy to its own detached backups
    process.env.DEFAULT_RETENTION_COUNT = '1';
    await runGlobalRetentionSweep();
    expect(await detached(userId)).toEqual([mine[1]]);
    expect(await detached(otherUser)).toEqual([theirs[1]]);
  });
});
