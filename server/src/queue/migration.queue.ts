import { Queue, Worker, Job } from 'bullmq';
import { getRedisConfig } from '../config/redis';
import { prisma } from '../config/database';
import { ConnectionConfig } from '../services/engines/base.engine';
import { runMigration } from '../services/migrations';
import { logger } from '../config/logger';
import { publishProgress, MIGRATION_PROGRESS_CHANNEL } from '../services/sse.service';
import { notify } from '../services/notification.service';

export const MIGRATION_QUEUE_NAME = 'migrations';

export interface MigrationJobData {
  migrationId: string;
  sourceConfig: ConnectionConfig;
  targetConfig: ConnectionConfig;
  tables?: string[];
  batchSize?: number;
  targetOwnsObjects?: boolean;
}

let migrationQueue: Queue<MigrationJobData>;

export function getMigrationQueue(): Queue<MigrationJobData> {
  if (!migrationQueue) {
    migrationQueue = new Queue<MigrationJobData>(MIGRATION_QUEUE_NAME, {
      connection: getRedisConfig(),
    });
  }
  return migrationQueue;
}

export async function addMigrationJob(data: MigrationJobData): Promise<void> {
  const queue = getMigrationQueue();
  await queue.add('migration', data, {
    attempts: 2,
    backoff: { type: 'exponential', delay: 10000 },
    removeOnComplete: { count: 50 },
    removeOnFail: { count: 50 },
  });
}

export function createMigrationWorker(): Worker<MigrationJobData> {
  const worker = new Worker<MigrationJobData>(
    MIGRATION_QUEUE_NAME,
    async (job: Job<MigrationJobData>) => {
      const { migrationId, sourceConfig, targetConfig, tables, batchSize, targetOwnsObjects } = job.data;

      logger.info(`Migration worker picked job ${job.id} (migrationId=${migrationId})`);

      await prisma.migration.update({
        where: { id: migrationId },
        data: { status: 'RUNNING', startedAt: new Date(), progress: 0 },
      });

      try {
        let lastProgressUpdate = 0;
        let hasPublishedProgress = false;

        const result = await runMigration(sourceConfig, targetConfig, {
          tables,
          batchSize: batchSize ?? 500,
          targetOwnsObjects: targetOwnsObjects === true,
          onProgress: async (info) => {
            const now = Date.now();
            const shouldPublish =
              !hasPublishedProgress ||
              info.progress >= 100 ||
              now - lastProgressUpdate > 3000;

            if (shouldPublish) {
              lastProgressUpdate = now;
              hasPublishedProgress = true;
              logger.info(
                `Migration ${migrationId} progress ${Math.min(info.progress, 99)}% ` +
                `(table=${info.currentTable}, tables=${info.tablesCompleted}/${info.tableCount}, rows=${info.rowsMigrated})`
              );
              await prisma.migration.update({
                where: { id: migrationId },
                data: {
                  progress: Math.min(info.progress, 99),
                  currentTable: info.currentTable,
                  tablesCompleted: info.tablesCompleted,
                  tableCount: info.tableCount,
                  rowsMigrated: info.rowsMigrated,
                },
              });
              await publishProgress(MIGRATION_PROGRESS_CHANNEL(migrationId), {
                progress: Math.min(info.progress, 99),
                status: 'RUNNING',
                currentTable: info.currentTable,
                tablesCompleted: info.tablesCompleted,
                tableCount: info.tableCount,
                rowsMigrated: Number(info.rowsMigrated),
              });
            }
          },
        });

        await prisma.migration.update({
          where: { id: migrationId },
          data: {
            status: 'COMPLETED',
            progress: 100,
            rowsMigrated: result.rowsMigrated,
            completedAt: new Date(),
            currentTable: null,
          },
        });

        await publishProgress(MIGRATION_PROGRESS_CHANNEL(migrationId), {
          progress: 100,
          status: 'COMPLETED',
          rowsMigrated: Number(result.rowsMigrated),
        });

        logger.info(`✅ Migration ${migrationId} completed. Rows migrated: ${result.rowsMigrated}`);

        // Fetch userId for notification
        const migRecord = await prisma.migration.findUnique({
          where: { id: migrationId },
          include: { sourceConnection: { select: { userId: true, name: true } }, targetConnection: { select: { name: true } } },
        });
        if (migRecord) {
          if (migRecord.sourceConnection && migRecord.sourceConnection.userId) {
            void notify(migRecord.sourceConnection.userId, {
              event: 'MIGRATION_COMPLETED',
              title: 'Migration Completed',
              message: `Migration to ${migRecord.targetConnection.name} completed successfully`
            });
          }
        }

        return result;
      } catch (error: any) {
        const errMsg = error instanceof Error ? error.message : 'Unknown error';
        await prisma.migration.update({
          where: { id: migrationId },
          data: { status: 'FAILED', error: errMsg, completedAt: new Date() },
        });
        await publishProgress(MIGRATION_PROGRESS_CHANNEL(migrationId), { status: 'FAILED', error: errMsg });

        const migRecord = await prisma.migration.findUnique({
          where: { id: migrationId },
          include: { sourceConnection: { select: { userId: true, name: true } }, targetConnection: { select: { name: true } } },
        });
        if (migRecord) {
          if (migRecord?.sourceConnection && migRecord.sourceConnection.userId) {
            void notify(migRecord.sourceConnection.userId, {
              event: 'MIGRATION_FAILED',
              title: 'Migration Failed',
              message: `Migration to ${migRecord.targetConnection.name} failed`
            });
          }
        }

        logger.error(`❌ Migration ${migrationId} failed:`, error);
        throw error;
      }
    },
    {
      connection: getRedisConfig(),
      concurrency: 2, // max 2 migrations in parallel
    }
  );

  worker.on('completed', (job) => logger.info(`Migration job ${job.id} completed`));
  worker.on('failed', (job, err) => logger.error(`Migration job ${job?.id} failed:`, err));
  worker.on('active', (job) => logger.info(`Migration job ${job.id} is active`));
  worker.on('stalled', (jobId) => logger.warn(`Migration job ${jobId} stalled`));
  worker.on('error', (err) => logger.error('Migration worker error:', err));

  return worker;
}
