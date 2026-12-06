import 'dotenv/config';
import app from './app';
import { logger } from './config/logger';
import { connectRedis, disconnectRedis } from './config/redis';
import { startWorkers, stopWorkers } from './queue/workers';
import { prisma } from './config/database';
import { initCrypto } from './services/crypto.service';
import fs from 'fs';
import path from 'path';
import { upgradeLegacyRefreshTokens, checkJwtSecrets } from './services/token.service';
import { markWorkersStarted } from './services/health.service';

/** Loud warnings for common environment-file exposure mistakes. */
function auditEnvFileSecurity(): void {
  const envPath = path.join(process.cwd(), '.env');
  try {
    const mode = fs.statSync(envPath).mode & 0o077;
    if (mode !== 0) {
      logger.warn(`⚠️  .env is group/world readable (mode ${mode.toString(8).padStart(2, '0')}) — run: chmod 600 ${envPath}`);
    }
  } catch {
    /* no .env in cwd — nothing to audit */
  }
  if (process.env.NODE_ENV === 'production' && typeof process.getuid === 'function' && process.getuid() === 0) {
    logger.warn('⚠️  Running as root in production — use a dedicated unprivileged user for the app');
  }
  if (process.env.NODE_ENV === 'production' && !process.env.REDIS_PASSWORD) {
    logger.warn('⚠️  REDIS_PASSWORD is not set — give Redis a password (requirepass) so only the app can read and change its job queues');
  }
  // KMS mode always makes the KMS key primary (key-manager.ts); plaintext env keys
  // left alongside it are decrypt-only and KeyManager warns about them itself.
  if (process.env.NODE_ENV === 'production' && !process.env.KMS_WRAPPED_MASTER_KEY && (process.env.ENCRYPTION_KEY || process.env.ENCRYPTION_KEY_PRIMARY)) {
    logger.warn('⚠️  ENCRYPTION_KEY is a plaintext env var — consider the KMS kill-switch (KMS_WRAPPED_MASTER_KEY) so the master key never touches disk');
  }
}
import { ensureStorageDir, getStoragePath } from './services/storage.service';
import { cleanupOrphanedDrills } from './services/restore-drill.service';
import { logAudit } from './services/audit.service';
import { startDbGateway, stopDbGateway } from './services/db-gateway/gateway.service';

/**
 * Idempotent admin bootstrap: promote ADMIN_EMAIL to role ADMIN at startup.
 * The migration already promotes the earliest user; this covers promoting a
 * different account without touching the DB by hand. Best-effort — a missing
 * user only logs a warning and never blocks boot.
 */
async function ensureAdminBootstrap(): Promise<void> {
  const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  if (!adminEmail) return;
  const user = await prisma.user.findFirst({
    where: { email: adminEmail },
    select: { id: true, email: true, role: true },
  });
  if (!user) {
    logger.warn(`⚠️  ADMIN_EMAIL=${adminEmail} matches no user — admin not promoted`);
    return;
  }
  if (user.role === 'ADMIN') return;
  await prisma.user.update({ where: { id: user.id }, data: { role: 'ADMIN' } });
  await logAudit(user.id, 'ADMIN_PROMOTED', 'user', { email: user.email, via: 'ADMIN_EMAIL env' });
  logger.info(`👑 Promoted ${user.email} to ADMIN (ADMIN_EMAIL)`);
}

/**
 * The app keeps state in process memory (passkey challenges, login lockouts,
 * rate limits, real-time sync polling, restore drills). A second copy of the
 * process would split that state: passkey logins fail at random, lockouts and
 * rate limits can be bypassed, and every real-time sync runs twice.
 * So refuse to start any pm2 instance other than the first.
 */
function refuseExtraInstances(): void {
  const instance = process.env.NODE_APP_INSTANCE;
  if (instance === undefined || instance === '0' || process.env.ALLOW_MULTIPLE_INSTANCES === 'true') return;
  logger.error(
    `❌ Refusing to start pm2 instance ${instance}: DbBackup must run as a single process. ` +
    'Use exec_mode "fork" with instances: 1 (see ecosystem.config.cjs), then: pm2 delete <name> && pm2 start ecosystem.config.cjs',
  );
  process.exit(1);
}

const PORT = process.env.PORT || 3001;

// Last-resort: a crash on an unhandled stream error (EPIPE etc.) takes the
// whole app down — log it, keep serving, and rely on PM2 restart if it recurs.
process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception (app continuing):', err);
});
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection (app continuing):', reason);
});

async function bootstrap() {
  try {
    refuseExtraInstances();
    auditEnvFileSecurity();
    await initCrypto();
    checkJwtSecrets();
    ensureStorageDir(getStoragePath());
    await cleanupOrphanedDrills();
    const upgraded = await upgradeLegacyRefreshTokens();
    if (upgraded > 0) logger.info(`🔐 Hashed ${upgraded} refresh token(s) stored in plain text by an older version`);
    await connectRedis();
    await startWorkers();
    markWorkersStarted();
    await ensureAdminBootstrap();

    const server = app.listen(PORT, () => {
      logger.info(`🚀 Server running on port ${PORT} [${process.env.NODE_ENV}]`);
    });

    // Database access gateway (off unless DB_GATEWAY_PORT is set)
    await startDbGateway().catch((err) => logger.error('DB gateway failed to start:', err));

    // Graceful shutdown
    const shutdown = async (signal: string) => {
      logger.info(`Received ${signal}, shutting down gracefully...`);
      
      server.close(() => {
        logger.info('HTTP server closed');
      });

      await stopDbGateway().catch(() => {});
      await stopWorkers();
      logger.info('Workers stopped');

      await prisma.$disconnect();
      logger.info('Prisma disconnected');

      await disconnectRedis();
      logger.info('Redis disconnected');

      process.exit(0);
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));

    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        logger.error(`❌ Port ${PORT} is already in use. Run: lsof -ti :${PORT} | xargs kill -9`);
      } else {
        logger.error('Server error:', err);
      }
      process.exit(1);
    });
  } catch (error) {
    logger.error('Failed to start server:', error);
    process.exit(1);
  }
}

bootstrap();
