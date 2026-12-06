import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import { DatabaseType } from '@prisma/client';
import { prisma } from '../../config/database';
import { KeyManager, getKeyManager } from './key-manager';
import { reencryptStoredCredentials } from './reencrypt.service';

const OLD = crypto.randomBytes(32).toString('hex');
const NEW = crypto.randomBytes(32).toString('hex');
const OTHER = crypto.randomBytes(32).toString('hex');
const ENV = ['ENCRYPTION_KEY', 'ENCRYPTION_KEY_PRIMARY', 'ENCRYPTION_KEY_V1', 'KMS_WRAPPED_MASTER_KEY'];

/** A KeyManager with exactly these keys; the process keeps its own settings. */
function managerWith(env: Record<string, string>): KeyManager {
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, env);
  try {
    return new KeyManager();
  } finally {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

/** Integration (Postgres): moving every stored credential to a new primary key. */
describe('reencryptStoredCredentials', () => {
  let saved: Record<string, string | undefined>;
  beforeAll(() => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    for (const k of ENV) delete process.env[k];
    // Mid-rotation: the new key encrypts, the old one is kept to read
    process.env.ENCRYPTION_KEY_PRIMARY = NEW;
    process.env.ENCRYPTION_KEY_V1 = OLD;
    getKeyManager();
  });
  afterAll(() => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('rewrites every encrypted column with the primary key and reports what it cannot read', async () => {
    const old = managerWith({ ENCRYPTION_KEY_PRIMARY: OLD });
    const other = managerWith({ ENCRYPTION_KEY_PRIMARY: OTHER });
    const user = await prisma.user.create({ data: { email: `re-${Date.now()}@example.com`, name: 'R', passwordHash: 'h' } });
    const conn = await prisma.connection.create({
      data: {
        userId: user.id, name: 'c', type: DatabaseType.POSTGRESQL, port: 5432,
        host: old.encrypt('db.example.com'), username: old.encrypt('app'), password: old.encrypt('pw-1'), database: old.encrypt('shop'),
        sslEnabled: true, sslKey: old.encrypt('TLS-KEY'),
        sshEnabled: true, sshHost: getKeyManager().encrypt('bastion.example.com'), sshUsername: old.encrypt('jump'), sshPrivateKey: other.encrypt('LOST'),
      },
    });
    await prisma.storageSettings.create({
      data: {
        userId: user.id, accessKeyId: old.encrypt('AKIA-TEST'), secretAccessKey: old.encrypt('s3-secret'),
        backupPassphrase: old.encrypt('pass-2'), backupPassphraseHistory: [old.encrypt('pass-1'), getKeyManager().encrypt('pass-0')],
      },
    });
    const access = await prisma.dbAccess.create({
      data: {
        userId: user.id, connectionId: conn.id, name: 'gw', username: `gw_${Date.now()}`, hashNative: '00'.repeat(20), hashSha2: '00'.repeat(32),
        database: 'shop', tables: [], privileges: ['SELECT'], backendUser: 'dbb_gw', backendHost: '%', backendPassword: old.encrypt('gw-pw'),
      },
    });
    await prisma.notificationSettings.create({
      data: { userId: user.id, smtpPass: old.encrypt('smtp-pw'), discordWebhookUrl: 'https://discord.example.com/api/webhooks/1/abc' },
    });

    const result = await reencryptStoredCredentials();
    // 6 connection columns (host, username, password, database, sslKey, sshUsername), 2 S3, the passphrase,
    // 1 history entry, smtpPass, the plain-text Discord URL and the gateway's backend password;
    // sshHost and one history entry already used NEW
    expect(result).toEqual({ rewritten: 13, current: 2, unreadable: [`connection.sshPrivateKey (id ${conn.id})`] });

    // Everything but the unreadable value now decrypts with the new key alone
    const after = managerWith({ ENCRYPTION_KEY_PRIMARY: NEW });
    const c = await prisma.connection.findUniqueOrThrow({ where: { id: conn.id } });
    expect([c.host, c.username, c.password, c.database, c.sslKey, c.sshHost, c.sshUsername].map((v) => after.decrypt(v!)))
      .toEqual(['db.example.com', 'app', 'pw-1', 'shop', 'TLS-KEY', 'bastion.example.com', 'jump']);
    expect(other.decrypt(c.sshPrivateKey!)).toBe('LOST'); // left as it was
    const s = await prisma.storageSettings.findUniqueOrThrow({ where: { userId: user.id } });
    expect([s.accessKeyId, s.secretAccessKey, s.backupPassphrase].map((v) => after.decrypt(v!))).toEqual(['AKIA-TEST', 's3-secret', 'pass-2']);
    expect((s.backupPassphraseHistory as string[]).map((v) => after.decrypt(v))).toEqual(['pass-1', 'pass-0']);
    const n = await prisma.notificationSettings.findUniqueOrThrow({ where: { userId: user.id } });
    expect(after.decrypt(n.smtpPass!)).toBe('smtp-pw');
    expect(after.decrypt(n.discordWebhookUrl!)).toBe('https://discord.example.com/api/webhooks/1/abc');
    expect(after.decrypt((await prisma.dbAccess.findUniqueOrThrow({ where: { id: access.id } })).backendPassword)).toBe('gw-pw');

    // A second run has nothing to do
    expect(await reencryptStoredCredentials()).toMatchObject({ rewritten: 0, current: 15 });
  }, 60_000); // each value costs a PBKDF2 derivation per key tried
});
