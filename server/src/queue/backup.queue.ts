import { Queue, Worker, Job, UnrecoverableError } from 'bullmq';
import fs from 'fs';
import { getRedisConfig } from '../config/redis';
import { prisma } from '../config/database';
import { engineFactory } from '../services/engines/engine.factory';
import { ConnectionConfig, BackupFormat } from '../services/engines/base.engine';
import { logger } from '../config/logger';
import { verifyBackup } from '../services/verification.service';
import { publishProgress, BACKUP_PROGRESS_CHANNEL } from '../services/sse.service';
import { notify } from '../services/notification.service';
import { uploadBackupFile, deleteBackupArtifact } from '../services/storage.service';
import { encryptBackupFile, decryptBackupFile, sha256File } from '../services/backup-crypto.service';
import { enforceRetentionForConnection, getRetentionPolicy, previewRetentionFreedBytes } from '../services/retention.service';
import { decrypt } from '../services/crypto.service';
import { sanitizeConfig } from '../utils/sanitize';
import { logAudit } from '../services/audit.service';
import { assertQuotaAllowsFile } from '../services/quota.service';
import { toEngineConfig } from '../services/engines/connection-config';
import { startProgressTracker, expectedBackupBytes, ProgressTracker } from '../services/backup-progress.service';
import { checkCompletedBackup } from '../services/monitors/monitor.service';

export const BACKUP_QUEUE_NAME = 'backups';

export interface BackupJobData {
  backupId: string;
  connectionId: string;
  outputDir: string;
  format?: BackupFormat;
}

// Decrypt connection config at execution time (not stored in Redis)
async function decryptConn(connectionId: string): Promise<ConnectionConfig> {
  const conn = await prisma.connection.findUnique({ where: { id: connectionId } });
  if (!conn) throw new Error(`Connection not found: ${connectionId}`);
  return await toEngineConfig(conn);
}

async function getMaxRetentionDays(userId: string): Promise<number | null> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { maxRetentionDays: true } });
  return row?.maxRetentionDays ?? null;
}

let backupQueue: Queue<BackupJobData>;

export function getBackupQueue(): Queue<BackupJobData> {
  if (!backupQueue) {
    backupQueue = new Queue<BackupJobData>(BACKUP_QUEUE_NAME, {
      connection: getRedisConfig(),
    });
  }
  return backupQueue;
}

export async function addBackupJob(data: Omit<BackupJobData, 'config'>): Promise<void> {
  const queue = getBackupQueue();
  await queue.add('backup', data, {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5000 },
  });
}

export function createBackupWorker(): Worker<BackupJobData> {
  const worker = new Worker<BackupJobData>(
    BACKUP_QUEUE_NAME,
    async (job: Job<BackupJobData>) => {
      const { backupId, connectionId: connId, outputDir, format } = job.data;
      
      // Decrypt connection config at execution time
      const config = await decryptConn(connId);
      logger.info(`Backup worker picked job ${job.id} (backupId=${backupId}, db=${config.database})`, sanitizeConfig(config as unknown as Record<string, unknown>));

      // Fetch backup row for userId (denormalized) for notifications/retention
      const backupRecord = await prisma.backup.findUnique({
        where: { id: backupId },
        select: { userId: true, connectionId: true, filePath: true, status: true, strategy: true, triggeredBy: true },
      });
      // Re-delivered after it already finished (the app died between marking it
      // COMPLETED and BullMQ recording that): never redo it or touch its file
      if (backupRecord?.status === 'COMPLETED') {
        logger.warn(`Backup ${backupId} is already COMPLETED; skipping re-delivered job ${job.id}`);
        return;
      }
      const userId = backupRecord?.userId ?? '';
      const connectionId = backupRecord?.connectionId ?? connId;

      await prisma.backup.update({
        where: { id: backupId },
        // A re-run (retry, or re-queued after a restart) starts from a clean slate
        data: { status: 'RUNNING', startedAt: new Date(), progress: 0, error: null, completedAt: null, bytesWritten: 0, stage: null, filePath: 'pending' },
      });
      // A previous attempt that was killed mid-dump (restart, crash) left its
      // partial file behind; the path was recorded when that dump started
      if (backupRecord?.filePath && backupRecord.filePath !== 'pending') {
        await deleteBackupArtifact(userId, { filePath: backupRecord.filePath, storageType: 'LOCAL' })
          .catch((err) => logger.warn(`Could not remove partial file of backup ${backupId}:`, err));
      }

      const resolvedFormat = format ?? (config.type === 'POSTGRESQL' ? 'CUSTOM' : 'COMPRESSED_SQL');

      let tracker: ProgressTracker | null = null;
      try {
        const engine = engineFactory(config);

        // Live progress: bytes on disk vs. the last backup's size, plus a
        // heartbeat, so a long dump is visibly alive (or visibly stuck)
        const expected = await expectedBackupBytes(connectionId, resolvedFormat, backupId).catch(() => null);
        tracker = startProgressTracker(backupId, expected);

        const result = await engine.backup(outputDir, {
          format: resolvedFormat,
          strategy: backupRecord?.strategy === 'SSH_SERVER' ? 'SSH_SERVER' : 'TUNNEL',
          onBytes: (bytes) => tracker?.setBytes(bytes),
          onOutputPath: (p) => {
            void prisma.backup.update({ where: { id: backupId }, data: { filePath: p } })
              .catch((err) => logger.warn(`Could not record output path of backup ${backupId}:`, err));
          },
        });

        // ── Step 0: Storage quota (authoritative check — covers HTTP,
        // scheduled and MCP backups; the dump size is only known now).
        // Space the retention policy frees once this backup lands counts as
        // available, so a keep-last-N rotation is judged on its net size. ──
        if (userId) {
          const policy = await getRetentionPolicy(connectionId, await getMaxRetentionDays(userId));
          const reclaimable = await previewRetentionFreedBytes(
            connectionId,
            policy.retentionDays,
            policy.retentionCount,
            userId,
            backupRecord?.triggeredBy ?? null,
          ).catch(() => BigInt(0));
          const verdict = await assertQuotaAllowsFile(userId, result.fileSize, reclaimable);
          if (!verdict.ok) {
            // Discard the dump and fail WITHOUT retry: a quota block is not a
            // transient error, so throwing UnrecoverableError stops BullMQ's
            // 3-attempt retry while still flowing into the FAILED path below.
            try { fs.rmSync(result.filePath, { force: true, recursive: true }); } catch { /* best effort */ }
            logger.warn(`Backup ${backupId} rejected by storage quota: ${verdict.message}`);
            throw new UnrecoverableError(verdict.message);
          }
        }

        // ── Step 1: Verify integrity (plaintext) ──
        tracker.setStage('VERIFYING');
        const verification = await verifyBackup(result.filePath, config.type, resolvedFormat);

        // ── Step 1.5: Encrypt at rest (AES-256-GCM) when enabled ──
        // The plaintext is only deleted AFTER the encrypted copy is decrypted
        // back and hash-matched — a corrupt .enc can never replace good data.
        // If encryption fails verification twice, the plaintext backup is kept
        // (data safety wins over encryption) and an alert is sent.
        if (userId) {
          const settings = await prisma.storageSettings.findUnique({ where: { userId } });
          if (settings?.backupEncryptionEnabled && settings.backupPassphrase) {
            tracker.setStage('ENCRYPTING');
            const { decrypt } = await import('../services/crypto.service');
            const passphrase = decrypt(settings.backupPassphrase);
            const encPath = `${result.filePath}.enc`;
            const plainHash = await sha256File(result.filePath);

            let encryptedOk = false;
            for (let attempt = 1; attempt <= 2 && !encryptedOk; attempt++) {
              try {
                await encryptBackupFile(result.filePath, encPath, passphrase);
                const verifyCopy = `${encPath}.verify`;
                await decryptBackupFile(encPath, verifyCopy, passphrase);
                const roundTripOk = (await sha256File(verifyCopy)) === plainHash;
                fs.rmSync(verifyCopy, { force: true });
                if (!roundTripOk) throw new Error('decrypted copy does not match plaintext');
                encryptedOk = true;
              } catch (encErr) {
                logger.warn(`Backup encryption attempt ${attempt} failed:`, encErr);
                try { fs.rmSync(encPath, { force: true }); } catch { /* already gone */ }
              }
            }

            if (encryptedOk) {
              fs.rmSync(result.filePath, { force: true });
              result.filePath = encPath;
              result.fileName = `${result.fileName}.enc`;
            } else {
              logger.error('⚠️  Backup could NOT be safely encrypted — keeping UNENCRYPTED copy (no data loss)');
              void notify(userId, {
                event: 'ENCRYPTION_FAILED',
                title: '⚠️ Backup Stored Unencrypted',
                message: `Encryption of "${result.fileName}" failed verification twice. The backup was kept unencrypted so no data is lost — check disk space and settings.`,
                details: { File: result.fileName, Action: 'kept plaintext' },
              }).catch(() => undefined);
            }
          }
        }

        // ── Step 2: Upload to remote storage (S3 / Google Drive) if configured ──
        let storageType: 'LOCAL' | 'S3' | 'GOOGLE_DRIVE' = 'LOCAL';
        let storageKey: string | undefined;
        if (userId) {
          tracker.setStage('UPLOADING');
          const uploaded = await uploadBackupFile(userId, result.filePath, result.fileName).catch((err) => {
            logger.warn('Remote upload failed (keeping local):', err);
            return null;
          });
          if (uploaded) {
            storageType = uploaded.provider;
            storageKey = uploaded.storageKey;
          }
        }

        // ── Step 3: Mark completed ──
        await tracker.stop();
        await prisma.backup.update({
          where: { id: backupId },
          data: {
            status: 'COMPLETED',
            fileName: result.fileName,
            filePath: result.filePath,
            fileSize: result.fileSize,
            bytesWritten: result.fileSize,
            stage: null,
            progress: 100,
            completedAt: new Date(),
            checksum: verification.checksum || null,
            verified: verification.valid,
            verifiedAt: verification.valid ? new Date() : null,
            storageType,
            storageKey: storageKey ?? null,
          },
        });

        // ── Step 4: Publish completion via SSE ──
        await publishProgress(BACKUP_PROGRESS_CHANNEL(backupId), {
          progress: 100,
          status: 'COMPLETED',
          verified: verification.valid,
        });

        logger.info(`✅ Backup completed: ${result.fileName} (verified: ${verification.valid})`);

        if (userId) {
          await logAudit(userId, 'BACKUP_COMPLETED', 'backup', {
            backupId,
            connectionId,
            fileName: result.fileName,
            sizeBytes: Number(result.fileSize),
            storageType,
            verified: verification.valid,
          });
        }

        // Database monitors: this backup's size and duration against the earlier ones (never fails the backup)
        await checkCompletedBackup(backupId);

        // ── Step 5: Notify on completion ──
        if (userId) {
          const sizeStr = `${(Number(result.fileSize) / 1_048_576).toFixed(2)} MB`;
          if (!verification.valid) {
            void notify(userId, {
              event: 'VERIFICATION_FAILED',
              title: '⚠️ Backup Verification Failed',
              message: `Backup "${result.fileName}" completed but failed integrity check.`,
              details: { File: result.fileName, Error: verification.error ?? 'Unknown', Size: sizeStr },
            });
          } else {
            void notify(userId, {
              event: 'BACKUP_COMPLETED',
              title: '✅ Backup Completed',
              message: `Backup "${result.fileName}" completed and verified successfully.`,
              details: { File: result.fileName, Size: sizeStr, Storage: storageType },
            });
          }

          // ── Step 6: Enforce retention ──
          // Schedule policy if one exists, otherwise env-default fallback,
          // clamped to the user's maxRetentionDays cap. Awaited: the quota
          // check above already counted these deletions as free space.
          const policy = await getRetentionPolicy(connectionId, await getMaxRetentionDays(userId));
          if (policy.retentionDays > 0 || policy.retentionCount) {
            await enforceRetentionForConnection(
              connectionId,
              policy.retentionDays,
              policy.retentionCount,
              userId,
            ).catch((err) => logger.warn('Retention enforcement failed:', err));
          }
        }
      } catch (error) {
        await tracker?.stop();
        const errMsg = error instanceof Error ? error.message : 'Unknown error';
        await prisma.backup.update({
          where: { id: backupId },
          data: { status: 'FAILED', error: errMsg, completedAt: new Date(), stage: null },
        });
        await publishProgress(BACKUP_PROGRESS_CHANNEL(backupId), { progress: 0, status: 'FAILED', error: errMsg });
        logger.error(`❌ Backup failed for ${backupId}:`, error);

        if (userId) {
          await logAudit(userId, 'BACKUP_FAILED', 'backup', { backupId, connectionId, error: errMsg });
          void notify(userId, {
            event: 'BACKUP_FAILED',
            title: '❌ Backup Failed',
            message: `Backup job failed with error: ${errMsg}`,
            details: { 'Backup ID': backupId, Error: errMsg },
          });
        }

        throw error;
      }
    },
    { connection: getRedisConfig() }
  );

  worker.on('completed', (job) => logger.info(`Backup job ${job.id} completed`));
  worker.on('failed', (job, err) => logger.error(`Backup job ${job?.id} failed:`, err));
  worker.on('active', (job) => logger.info(`Backup job ${job.id} is active`));
  worker.on('stalled', (jobId) => logger.warn(`Backup job ${jobId} stalled`));
  worker.on('error', (err) => logger.error('Backup worker error:', err));

  return worker;
}
