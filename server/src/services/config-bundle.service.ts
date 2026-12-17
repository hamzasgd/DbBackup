import { randomUUID as uuidv4 } from 'crypto';
import { prisma } from '../config/database';
import type { Prisma } from '@prisma/client';
import { isMonitorKind } from './monitors/registry';
import { logger } from '../config/logger';
import { logAudit } from './audit.service';
import { AppError } from '../middleware/errorHandler';
import { notify } from './notification.service';
import crypto from 'crypto';
import { CronExpressionParser } from 'cron-parser';
import { encrypt, decrypt, encryptIfPresent } from './crypto.service';
import { assertDestinationAllowed, assertKeyFileAllowed, isInstallOwner } from './engines/destination-policy';

// Bundles are decrypted JSON written by whoever made the file, so only these
// scalar columns may be imported. Spreading the raw object let a bundle add
// relation writes (e.g. nested `backups: { create: [...] }` rows with an
// arbitrary filePath that retention would later delete recursively).
const CONNECTION_OPTIONAL_FIELDS = [
  'sslCa', 'sslCert', 'sslKey', 'sshHost', 'sshUsername', 'sshPrivateKey',
  'sshPrivateKeyPath', 'sshPassphrase', 'sshHostKey',
] as const;
const NOTIFICATION_FIELDS = [
  'emailEnabled', 'emailAddress', 'smtpHost', 'smtpPort', 'smtpUser', 'smtpPass', 'smtpSecure',
  'slackEnabled', 'slackWebhookUrl', 'ntfyEnabled', 'ntfyServerUrl', 'ntfyTopic',
  'telegramEnabled', 'telegramBotToken', 'telegramChatId', 'discordEnabled', 'discordWebhookUrl',
  'whatsappEnabled', 'whatsappPhoneNumberId', 'whatsappAccessToken', 'whatsappRecipient',
  'notifyOnSuccess', 'notifyOnFailure', 'notifyOnRetention', 'notifyOnLogin', 'notifyOnStorage', 'notifyOnMonitor',
] as const;
const CONNECTION_TYPES = ['MYSQL', 'MARIADB', 'POSTGRESQL', 'MONGODB', 'REDIS'];

// Columns the app stores encrypted with its own key. Version 2 bundles carry
// them in plain text (inside the passphrase-sealed file) and import encrypts
// them again. Ciphertext from a bundle is never stored: all accounts share one
// key, so a stored ciphertext that the app later decrypts for display would
// turn any copied ciphertext into plain text for whoever imported it.
const CONNECTION_REQUIRED_SECRETS = ['host', 'username', 'password', 'database'] as const;
const CONNECTION_OPTIONAL_SECRETS = new Set(['sslCa', 'sslCert', 'sslKey', 'sshHost', 'sshUsername', 'sshPrivateKey', 'sshPassphrase']);
const NOTIFICATION_SECRETS = new Set(['smtpPass', 'slackWebhookUrl', 'discordWebhookUrl', 'telegramBotToken', 'whatsappAccessToken']);
/** Bundle format whose secrets are plain text */
const BUNDLE_VERSION = 2;
/** Shortest passphrase accepted for a new bundle: it now protects plain-text credentials */
export const MIN_BUNDLE_PASSPHRASE = 12;

function decryptForBundle(what: string, value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const v = String(value);
  // discordWebhookUrl was stored in plain text by older versions
  if (/^https?:\/\//i.test(v)) return v;
  try {
    return decrypt(v);
  } catch {
    throw new AppError(`${what} cannot be decrypted with this server's keys, so it cannot be exported`, 409);
  }
}

function optString(v: unknown): string | null {
  return v === null || v === undefined || v === '' ? null : String(v);
}

function optInt(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

/**
 * Config bundle — "backup DbBackup itself". Exports ALL connections,
 * schedules, notification settings and storage settings as a single
 * encrypted JSON file. On a fresh server, import restores everything
 * in one step (encrypted with the backup passphrase so it's safe to
 * store anywhere, including S3/Drive).
 *
 * Format: [magic "DBBUNDLE"][salt 16][iv 12][ciphertext][GCM tag 16]
 */

const MAGIC = Buffer.from('DBBUNDLE', 'ascii');
/** Same layout, stronger key derivation (scrypt N=2^17): written since bundles hold plain-text secrets */
const MAGIC_V2 = Buffer.from('DBBUNDL2', 'ascii');

function deriveKey(passphrase: string, salt: Buffer, strong: boolean): Buffer {
  return strong
    ? crypto.scryptSync(passphrase, salt, 32, { N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 })
    : crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
}

export async function exportBundle(userId: string, passphrase: string): Promise<Buffer> {
  // Gather everything
  const [connections, schedules, notifSettings, storageSettings, mcpKeys, monitors] = await Promise.all([
    prisma.connection.findMany({ where: { userId } }),
    prisma.schedule.findMany({ where: { connection: { userId } } }),
    prisma.notificationSettings.findUnique({ where: { userId } }),
    prisma.storageSettings.findUnique({ where: { userId } }),
    prisma.mcpApiKey.findMany({ where: { userId, revokedAt: null } }),
    prisma.monitor.findMany({ where: { userId, connectionId: { not: null } } }),
  ]);

  // Strip fields that shouldn't be in the bundle; secrets in plain text (see BUNDLE_VERSION)
  const cleanConnections = connections.map((c) => {
    const { id: _i, userId: _u, createdAt: _c, updatedAt: _up, ...rest } = c as Record<string, unknown>;
    for (const k of [...CONNECTION_REQUIRED_SECRETS, ...CONNECTION_OPTIONAL_SECRETS]) {
      rest[k] = decryptForBundle(`Connection "${c.name}" (${k})`, rest[k]);
    }
    return { ...rest, id: c.id };
  });
  const cleanSchedules = schedules.map((s) => { const { id: _i, connectionId, createdAt: _c, updatedAt: _up, lastRunAt: _l, nextRunAt: _n, ...rest } = s as Record<string, unknown>; return { ...rest, _originalConnectionId: connectionId }; });
  const cleanNotif = notifSettings
    ? Object.fromEntries(Object.entries(notifSettings)
      .filter(([k]) => !['id', 'userId', 'createdAt', 'updatedAt'].includes(k))
      .map(([k, v]) => [k, NOTIFICATION_SECRETS.has(k) ? decryptForBundle(`Notification setting ${k}`, v) : v]))
    : null;
  const cleanStorage = storageSettings ? Object.fromEntries(Object.entries(storageSettings).filter(([k]) => !['id', 'userId', 'createdAt', 'updatedAt'].includes(k))) : null;
  const cleanMcpKeys = mcpKeys.map(({ id, userId: _u, keyHash, keyPrefix, createdAt, lastUsedAt, ...rest }) => ({ ...rest, _note: 'keyHash not exportable — recreate keys manually' }));

  const bundle = {
    version: BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    connections: cleanConnections,
    schedules: cleanSchedules,
    notificationSettings: cleanNotif,
    storageSettings: cleanStorage,
    mcpKeys: cleanMcpKeys,
    // Only what was set; the state is read again on the importing server
    monitors: monitors.map((m) => ({
      kind: m.kind, enabled: m.enabled, warnAt: m.warnAt, critAt: m.critAt, options: m.options, _originalConnectionId: m.connectionId,
    })),
  };

  // Encrypt
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(passphrase, salt, true);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(bundle, null, 2);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  const result = Buffer.concat([MAGIC_V2, salt, iv, encrypted, tag]);
  await logAudit(userId, 'BUNDLE_EXPORT', 'settings', { connections: cleanConnections.length, schedules: cleanSchedules.length }, undefined);
  logger.info(`📦  Config bundle exported: ${cleanConnections.length} connections, ${cleanSchedules.length} schedules (${result.length} bytes encrypted)`);

  return result;
}

export async function importBundle(userId: string, data: Buffer, passphrase: string): Promise<{ connections: number; schedules: number }> {
  // Parse and decrypt
  if (data.length < MAGIC.length + 16 + 12 + 16) throw new Error('File too small to be a config bundle');
  const head = data.subarray(0, MAGIC.length);
  const strongKdf = head.equals(MAGIC_V2);
  if (!strongKdf && !head.equals(MAGIC)) throw new Error('Not a DbBackup config bundle');

  const salt = data.subarray(MAGIC.length, MAGIC.length + 16);
  const iv = data.subarray(MAGIC.length + 16, MAGIC.length + 28);
  const tag = data.subarray(data.length - 16);
  const ciphertext = data.subarray(MAGIC.length + 28, data.length - 16);

  const key = deriveKey(passphrase, salt, strongKdf);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');

  const bundle = JSON.parse(plaintext) as {
    version?: number;
    connections: Array<Record<string, unknown>>;
    schedules: Array<Record<string, unknown> & { _originalConnectionId?: string }>;
    notificationSettings?: Record<string, unknown>;
    storageSettings?: Record<string, unknown>;
    monitors?: Array<Record<string, unknown> & { _originalConnectionId?: string }>;
  };

  // Older bundles hold ciphertext made with the exporting server's key, which
  // this server would store as is and later decrypt. Only the install owner,
  // who holds that key anyway, may import one.
  const plainSecrets = bundle.version === BUNDLE_VERSION;
  if (!plainSecrets && !(await isInstallOwner(userId))) {
    throw new AppError('This bundle was made by an older DbBackup version. Export it again from the current version, then import that file.', 400);
  }

  // Connection limit: reject the WHOLE import up front if it would exceed the
  // user's quota — never half-apply a bundle.
  const [existingCount, limitRow] = await Promise.all([
    prisma.connection.count({ where: { userId } }),
    prisma.user.findUnique({ where: { id: userId }, select: { connectionLimit: true } }),
  ]);
  const limit = limitRow?.connectionLimit ?? null;
  if (limit !== null && existingCount + (bundle.connections?.length ?? 0) > limit) {
    throw new AppError(
      `Connection limit reached: importing ${bundle.connections?.length ?? 0} connection(s) ` +
      `would exceed your limit of ${limit} (you have ${existingCount}). ` +
      `Delete connections or ask the administrator for more space.`,
      403,
    );
  }

  // Retention cap: a bundle schedule may not keep data longer than the
  // user's maxRetentionDays. Reject the WHOLE import up front — silently
  // deleting backups sooner than the bundle promised would lose data.
  const capRow = await prisma.user.findUnique({ where: { id: userId }, select: { maxRetentionDays: true } });
  const retentionCap = capRow?.maxRetentionDays ?? null;
  if (retentionCap !== null) {
    const over = (bundle.schedules ?? []).filter((sc) => (optInt(sc.retentionDays) ?? 30) > retentionCap);
    if (over.length > 0) {
      throw new AppError(
        `Retention cap exceeded: ${over.length} schedule(s) in the bundle keep backups longer than your maximum of ${retentionCap} days. ` +
        `Ask the administrator for a longer retention, or re-export the bundle with shorter schedules.`,
        403,
      );
    }
  }

  // Secret columns: encrypted here (version 2), or the owner's old ciphertext as is
  const secret = (v: unknown) => (plainSecrets ? encrypt(String(v ?? '')) : String(v ?? ''));
  const optionalSecret = (v: string | null) => (plainSecrets ? encryptIfPresent(v) : v);

  // Every destination is checked before anything is stored
  if (plainSecrets) {
    for (const conn of bundle.connections ?? []) {
      await assertDestinationAllowed(userId, {
        host: String(conn.host ?? ''), port: optInt(conn.port) ?? 3306, sshEnabled: Boolean(conn.sshEnabled),
        sshHost: optString(conn.sshHost), sshPort: optInt(conn.sshPort) ?? 22,
      });
    }
  }
  for (const conn of bundle.connections ?? []) await assertKeyFileAllowed(userId, optString(conn.sshPrivateKeyPath));

  // Import connections (create new, map old IDs to new)
  const idMap = new Map<string, string>();
  let connCount = 0;
  for (const conn of bundle.connections ?? []) {
    const newId = uuidv4();
    const oldId = String(conn.id ?? '');
    if (oldId) idMap.set(oldId, newId);
    const type = String(conn.type ?? 'MYSQL');
    if (!CONNECTION_TYPES.includes(type)) throw new Error(`Bundle connection has an unknown type: ${type}`);
    const optional = Object.fromEntries(CONNECTION_OPTIONAL_FIELDS.map((k) => {
      const v = optString(conn[k]);
      return [k, CONNECTION_OPTIONAL_SECRETS.has(k) ? optionalSecret(v) : v];
    }));
    await prisma.connection.create({
      data: {
        id: newId,
        userId,
        name: String(conn.name ?? 'imported'),
        type: type as never,
        host: secret(conn.host),
        port: optInt(conn.port) ?? 3306,
        username: secret(conn.username),
        password: secret(conn.password),
        database: secret(conn.database),
        sslEnabled: Boolean(conn.sslEnabled),
        sshEnabled: Boolean(conn.sshEnabled),
        sshPort: optInt(conn.sshPort) ?? 22,
        connectionTimeout: optInt(conn.connectionTimeout) ?? 30000,
        heartbeatEnabled: Boolean(conn.heartbeatEnabled),
        compressTraffic: Boolean(conn.compressTraffic),
        writeProtected: Boolean(conn.writeProtected),
        expectedBackupHours: optInt(conn.expectedBackupHours),
        ...optional,
      },
    });
    connCount++;
  }

  // Import schedules (remap connectionId)
  let schedCount = 0;
  for (const sched of bundle.schedules ?? []) {
    const mappedConnId = sched._originalConnectionId ? idMap.get(sched._originalConnectionId) : null;
    if (!mappedConnId) continue; // schedule references a connection that wasn't imported
    const cronExpression = String(sched.cronExpression ?? '0 3 * * *');
    try {
      CronExpressionParser.parse(cronExpression);
    } catch {
      throw new Error(`Bundle schedule "${String(sched.name ?? '')}" has an invalid cron expression`);
    }
    await prisma.schedule.create({
      data: {
        id: uuidv4(),
        connectionId: mappedConnId,
        name: String(sched.name ?? 'imported'),
        frequency: String(sched.frequency ?? 'DAILY') as never,
        cronExpression,
        isActive: Boolean(sched.isActive ?? true),
        retentionDays: optInt(sched.retentionDays) ?? 30,
        retentionCount: optInt(sched.retentionCount),
      },
    });
    schedCount++;
  }

  // Import monitor settings (remap connectionId); unknown kinds from a newer version are left out
  const optNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  for (const m of bundle.monitors ?? []) {
    const connectionId = m._originalConnectionId ? idMap.get(m._originalConnectionId) : null;
    const kind = String(m.kind ?? '');
    if (!connectionId || !isMonitorKind(kind)) continue;
    await prisma.monitor.create({
      data: {
        userId, connectionId, kind,
        enabled: Boolean(m.enabled ?? true),
        warnAt: optNum(m.warnAt),
        critAt: optNum(m.critAt),
        ...(m.options && typeof m.options === 'object' ? { options: m.options as Prisma.InputJsonValue } : {}),
      },
    });
  }

  // Import notification settings
  if (bundle.notificationSettings) {
    // Only known notification columns; never identity/ownership or relation fields
    const raw = bundle.notificationSettings as Record<string, unknown>;
    const nsData = Object.fromEntries(NOTIFICATION_FIELDS.filter((k) => k in raw).map((k) => [
      k, NOTIFICATION_SECRETS.has(k) ? optionalSecret(optString(raw[k])) : raw[k],
    ]));
    await prisma.notificationSettings.upsert({
      where: { userId },
      create: { userId, ...nsData } as never,
      update: nsData as never,
    });
  }

  await logAudit(userId, 'BUNDLE_IMPORT', 'settings', { connections: connCount, schedules: schedCount });
  logger.info(`📦  Config bundle imported: ${connCount} connections, ${schedCount} schedules`);

  void notify;
  return { connections: connCount, schedules: schedCount };
}
