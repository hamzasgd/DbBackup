import { createBackupWorker, getBackupQueue } from './backup.queue';
import { reconcileInterruptedBackups, reconcileInterruptedRestores, reconcileInterruptedDataSyncs } from '../services/backup-recovery.service';
import { createDataSyncWorker, getDataSyncQueue } from './data-sync.queue';
import { createScheduleWorker } from './schedule.queue';
import { createMigrationWorker, scrubMigrationJobCredentials } from './migration.queue';
import { createSyncWorker } from './sync';
import { createRetentionWorker, scheduleRetentionSweep } from './retention.queue';
import { createRestoreWorker, getRestoreQueue } from './restore.queue';
import { createHeartbeatWorker, scheduleHeartbeatChecks } from './heartbeat.queue';
import { logger } from '../config/logger';
import { startLiveSyncManager, stopLiveSyncManager } from '../services/data-sync/live-sync.service';
import { SyncEngineService } from '../services/sync/sync-engine.service';
import { PrismaClient } from '@prisma/client';

let backupWorker: ReturnType<typeof createBackupWorker>;
let scheduleWorker: ReturnType<typeof createScheduleWorker>;
let migrationWorker: ReturnType<typeof createMigrationWorker>;
let syncWorker: ReturnType<typeof createSyncWorker>;
let retentionWorker: ReturnType<typeof createRetentionWorker>;
let restoreWorker: ReturnType<typeof createRestoreWorker>;
let heartbeatWorker: ReturnType<typeof createHeartbeatWorker>;
let dataSyncWorker: ReturnType<typeof createDataSyncWorker>;
let backupReconcileTimer: NodeJS.Timeout | undefined;

/** How often backups orphaned by a stop/restart are looked for. */
const BACKUP_RECONCILE_MS = 2 * 60_000;

function runBackupReconcile(): void {
  reconcileInterruptedBackups(getBackupQueue())
    .then((n) => { if (n > 0) logger.warn(`Marked ${n} interrupted backup(s) as FAILED`); })
    .catch((err) => logger.warn('Backup reconcile failed:', err));
  reconcileInterruptedRestores(getRestoreQueue())
    .then((n) => { if (n > 0) logger.warn(`Marked ${n} interrupted restore(s) as FAILED`); })
    .catch((err) => logger.warn('Restore reconcile failed:', err));
  reconcileInterruptedDataSyncs(getDataSyncQueue())
    .then((n) => { if (n > 0) logger.warn(`Marked ${n} interrupted data sync run(s) as FAILED`); })
    .catch((err) => logger.warn('Data sync reconcile failed:', err));
}

export async function startWorkers(): Promise<void> {
  backupWorker = createBackupWorker();
  scheduleWorker = createScheduleWorker();
  migrationWorker = createMigrationWorker();
  syncWorker = createSyncWorker();
  retentionWorker = createRetentionWorker();
  restoreWorker = createRestoreWorker();
  heartbeatWorker = createHeartbeatWorker();
  dataSyncWorker = createDataSyncWorker();

  logger.info('✅ Queue workers started');
  logger.info(`Backup worker id=${backupWorker.id}`);
  logger.info(`Schedule worker id=${scheduleWorker.id}`);
  logger.info(`Migration worker id=${migrationWorker.id}`);
  logger.info(`Sync worker id=${syncWorker.id}`);
  logger.info(`Retention worker id=${retentionWorker.id}`);
  logger.info(`Restore worker id=${restoreWorker.id}`);
  logger.info(`Heartbeat worker id=${heartbeatWorker.id}`);

  // Fail backups left RUNNING/PENDING by a stop or restart (at startup, then
  // periodically: BullMQ may only give up on a stalled job a little later)
  runBackupReconcile();
  scrubMigrationJobCredentials()
    .then((n) => { if (n > 0) logger.warn(`Removed connection credentials from ${n} migration job(s) queued by an earlier version`); })
    .catch((err) => logger.warn('Could not check migration jobs for stored credentials:', err));
  backupReconcileTimer = setInterval(runBackupReconcile, BACKUP_RECONCILE_MS);
  backupReconcileTimer.unref?.();

  // Register the daily global retention sweep
  try {
    await scheduleRetentionSweep();
  } catch (error) {
    logger.error('Failed to schedule retention sweep:', error);
  }

  // Register the periodic DB heartbeat monitor
  try {
    await scheduleHeartbeatChecks();
  } catch (error) {
    logger.error('Failed to schedule heartbeat checks:', error);
  }

  // Follow the binary logs of enabled live syncs (and pick them up again after a restart)
  startLiveSyncManager();

  // Recover active real-time sync configurations after restart
  try {
    const syncEngine = new SyncEngineService();
    await syncEngine.recoverRealtimeConfigs();
  } catch (error) {
    logger.error('Failed to recover real-time sync configurations:', error);
  }
}

export async function stopWorkers(): Promise<void> {
  if (backupReconcileTimer) clearInterval(backupReconcileTimer);
  await stopLiveSyncManager();
  await backupWorker.close();
  await scheduleWorker.close();
  await migrationWorker.close();
  await syncWorker.close();
  await retentionWorker.close();
  await restoreWorker.close();
  await heartbeatWorker.close();
  await dataSyncWorker.close();
  logger.info('Workers stopped gracefully');
}
