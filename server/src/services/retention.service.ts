import { prisma } from '../config/database';
import { logger } from '../config/logger';
import { notify } from './notification.service';
import { deleteBackupArtifact } from './storage.service';

/** Backup.triggeredBy of a backup started by an MCP key without the admin scope */
export const MCP_KEY_TRIGGER = 'MCP_KEY';

/**
 * Keep-last-N windows: backups the owner started, and those an MCP key
 * without the admin scope started. Each is rotated on its own, so such a key
 * (which may not delete backups) cannot push the owner's backups out by
 * starting N of its own.
 */
type Window = 'owner' | 'mcp';
function windowOf(triggeredBy: string | null | undefined): Window {
  return triggeredBy === MCP_KEY_TRIGGER ? 'mcp' : 'owner';
}

/** The backups past the last `keep` of each window (input newest first). */
function pastWindow<T extends { triggeredBy: string | null }>(newestFirst: T[], keep: (w: Window) => number): T[] {
  const seen: Record<Window, number> = { owner: 0, mcp: 0 };
  return newestFirst.filter((b) => {
    const w = windowOf(b.triggeredBy);
    return ++seen[w] > keep(w);
  });
}

export interface RetentionResult {
  connectionId: string | null;
  deleted: number;
  freedBytes: bigint;
}

/**
 * Enforce retention for a single connection based on its schedule settings.
 * Deletes backups older than `retentionDays` AND/OR keeps only the last
 * `retentionCount` of each window (see pastWindow). Only `userId`'s backups
 * are considered: `connectionId: null` targets that account's backups
 * detached from deleted connections (env default policy).
 */
export async function enforceRetentionForConnection(
  connectionId: string | null,
  retentionDays: number,
  retentionCount: number | null,
  userId: string,
): Promise<RetentionResult> {
  const toDelete = new Set<string>();

  // Rule 1: by age
  if (retentionDays > 0) {
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
    const old = await prisma.backup.findMany({
      where: {
        userId,
        connectionId,
        status: 'COMPLETED',
        createdAt: { lt: cutoff },
      },
      select: { id: true },
    });
    old.forEach((b: { id: string }) => toDelete.add(b.id));
  }

  // Rule 2: keep only last N of each window
  if (retentionCount && retentionCount > 0) {
    const all = await prisma.backup.findMany({
      where: { userId, connectionId, status: 'COMPLETED' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, triggeredBy: true },
    });
    pastWindow(all, () => retentionCount).forEach((b) => toDelete.add(b.id));
  }

  if (toDelete.size === 0) {
    return { connectionId, deleted: 0, freedBytes: 0n };
  }

  const records = await prisma.backup.findMany({
    where: { id: { in: [...toDelete] }, userId },
    select: { id: true, filePath: true, fileSize: true, storageType: true, storageKey: true },
  });

  let freedBytes = 0n;
  for (const r of records) {
    // Deletes the S3 object (if any) AND the local file
    await deleteBackupArtifact(userId, r).catch((err) =>
      logger.warn(`Artifact cleanup failed for backup ${r.id}:`, err),
    );
    freedBytes += BigInt(r.fileSize);
  }

  await prisma.backup.deleteMany({ where: { id: { in: [...toDelete] }, userId } });

  logger.info(
    `🗑️  Retention: deleted ${toDelete.size} backup(s) for connection ${connectionId}`,
  );

  // Notify if any were deleted
  if (toDelete.size > 0 && userId) {
    const freedMB = Number(freedBytes / 1_048_576n);
    void notify(userId, {
      event: 'RETENTION_CLEANUP',
      title: 'Retention Policy Applied',
      message: `Auto-deleted ${toDelete.size} old backup(s) to enforce retention policy.`,
      details: {
        'Backups Deleted': toDelete.size,
        'Space Freed': `${freedMB} MB`,
        'Connection ID': connectionId ?? 'no connection (deleted)',
      },
    });
  }

  return { connectionId, deleted: toDelete.size, freedBytes };
}

/**
 * Bytes that retention will free once ONE more backup of this connection
 * completes: completed backups past the age cutoff, plus those pushed out of
 * their keep-last-N window, where the new one (started by `triggeredBy`)
 * takes a slot in its own. Mirrors enforceRetentionForConnection
 * (read-only), so the quota check can count a rotation's net size instead of
 * rejecting it for the old backup that is about to be deleted.
 */
export async function previewRetentionFreedBytes(
  connectionId: string,
  retentionDays: number,
  retentionCount: number | null,
  userId: string,
  triggeredBy: string | null = null,
): Promise<bigint> {
  const toDelete = new Map<string, bigint>();

  if (retentionDays > 0) {
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
    const old = await prisma.backup.findMany({
      where: { userId, connectionId, status: 'COMPLETED', createdAt: { lt: cutoff } },
      select: { id: true, fileSize: true },
    });
    old.forEach((b) => toDelete.set(b.id, BigInt(b.fileSize)));
  }

  if (retentionCount && retentionCount > 0) {
    const all = await prisma.backup.findMany({
      where: { userId, connectionId, status: 'COMPLETED' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, fileSize: true, triggeredBy: true },
    });
    // The incoming backup takes one of the N slots of its window
    const incoming = windowOf(triggeredBy);
    pastWindow(all, (w) => (w === incoming ? retentionCount - 1 : retentionCount))
      .forEach((b) => toDelete.set(b.id, BigInt(b.fileSize)));
  }

  let total = BigInt(0);
  for (const size of toDelete.values()) total += size;
  return total;
}

/**
 * Fallback policy for connections without any schedule.
 * Configurable via DEFAULT_RETENTION_DAYS / DEFAULT_RETENTION_COUNT (0 or unset = rule disabled).
 */
function envDefaultRetention(): { retentionDays: number; retentionCount: number | null } {
  const days = parseInt(process.env.DEFAULT_RETENTION_DAYS ?? '30', 10);
  const count = parseInt(process.env.DEFAULT_RETENTION_COUNT ?? '0', 10);
  return {
    retentionDays: Number.isFinite(days) && days > 0 ? days : 0,
    retentionCount: Number.isFinite(count) && count > 0 ? count : null,
  };
}

/**
 * Effective retention policy for a connection.
 * When multiple schedules exist, the strictest rule of each kind wins
 * (smallest retentionDays / smallest retentionCount) so no schedule's
 * policy is silently ignored.
 */
export async function getRetentionPolicy(
  connectionId: string | null,
  maxDays?: number | null,
): Promise<{ retentionDays: number; retentionCount: number | null }> {
  // Detached backups (connection deleted) fall back to the env default policy
  if (!connectionId) return envDefaultRetention();

  const schedules = await prisma.schedule.findMany({
    where: { connectionId },
    select: { retentionDays: true, retentionCount: true },
  });

  if (schedules.length === 0) {
    return envDefaultRetention();
  }

  const days = schedules.map((s) => s.retentionDays).filter((d) => d > 0);
  const counts = schedules
    .map((s) => s.retentionCount)
    .filter((c): c is number => typeof c === 'number' && c > 0);

  // Per-user cap: schedules may not keep data longer than maxRetentionDays.
  // (A disabled day-rule, 0, is left alone — the operator turned it off
  // deliberately; surprise deletions are worse than a soft cap.)
  let effectiveDays = days.length ? Math.min(...days) : 0;
  if (maxDays != null && effectiveDays > 0) effectiveDays = Math.min(effectiveDays, maxDays);

  return {
    retentionDays: effectiveDays,
    retentionCount: counts.length ? Math.min(...counts) : null,
  };
}

/**
 * Run retention across ALL connections that have completed backups (daily sweep).
 * Covers scheduled connections (schedule policy) and manual-only connections (env defaults).
 */
export async function runGlobalRetentionSweep(userId?: string): Promise<RetentionResult[]> {
  // Group by owner and connectionId; an owner's NULL connectionId (backups
  // kept after their connection was deleted) forms one group governed by the
  // env default policy.
  const connections = await prisma.backup.findMany({
    where: { status: 'COMPLETED', ...(userId ? { userId } : {}) },
    select: { connectionId: true, userId: true },
    distinct: ['userId', 'connectionId'],
  });

  // Per-owner retention caps, fetched once for the whole sweep
  const ownerIds = [...new Set(connections.map((c) => c.userId))];
  const capRows = await prisma.user.findMany({
    where: { id: { in: ownerIds } },
    select: { id: true, maxRetentionDays: true },
  });
  const caps = new Map(capRows.map((u) => [u.id, u.maxRetentionDays]));

  const results: RetentionResult[] = [];
  for (const { connectionId, userId: ownerId } of connections) {
    const policy = await getRetentionPolicy(connectionId, caps.get(ownerId) ?? null);
    if (policy.retentionDays <= 0 && !policy.retentionCount) continue;
    try {
      const result = await enforceRetentionForConnection(
        connectionId,
        policy.retentionDays,
        policy.retentionCount,
        ownerId,
      );
      if (result.deleted > 0) {
        const { logAudit } = await import('./audit.service');
        await logAudit(ownerId, 'RETENTION_SWEEP', 'backup', {
          connectionId: connectionId ?? null,
          deleted: result.deleted,
          freedBytes: Number(result.freedBytes),
        });
      }
      results.push(result);
    } catch (err) {
      logger.warn(`Retention sweep failed for connection ${connectionId ?? 'detached'}:`, err);
    }
  }
  return results;
}
