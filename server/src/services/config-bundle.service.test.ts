import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import { DatabaseType } from '@prisma/client';
import { prisma } from '../config/database';

process.env.ENCRYPTION_KEY_PRIMARY = process.env.ENCRYPTION_KEY_PRIMARY ?? '6'.repeat(64);

import { encrypt, decrypt } from './crypto.service';
import { exportBundle, importBundle } from './config-bundle.service';

/** A bundle file as an earlier version wrote it (any JSON, sealed with the old key derivation). */
function oldFormatBundle(json: object, passphrase: string): Buffer {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(json), 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from('DBBUNDLE', 'ascii'), salt, iv, body, cipher.getAuthTag()]);
}

/** Integration (Postgres): config bundle export and import. */
describe('config bundle', { timeout: 120_000 }, () => {
  const PASS = 'correct horse battery';
  let owner: string;
  let other: string;

  beforeEach(async () => {
    // The install owner is the oldest account. Created one after the other, both can get the same
    // millisecond, and the tie would go by random id: give the owner a clearly earlier one
    owner = (await prisma.user.create({ data: { email: `b-own-${Date.now()}@example.com`, name: 'O', passwordHash: 'h', createdAt: new Date(Date.now() - 60_000) } })).id;
    other = (await prisma.user.create({ data: { email: `b-usr-${Date.now()}@example.com`, name: 'U', passwordHash: 'h' } })).id;
  });

  const stored = (userId: string) => prisma.connection.create({
    data: {
      userId, name: 'shop', type: DatabaseType.POSTGRESQL, host: encrypt('203.0.113.9'), port: 5432,
      database: encrypt('shop'), username: encrypt('app'), password: encrypt('OWNER-DB-PASSWORD'), sslEnabled: true, sslKey: encrypt('TLS-KEY'),
    },
  });
  const plain = async (userId: string) => {
    const [c] = await prisma.connection.findMany({ where: { userId } });
    return { host: decrypt(c.host), password: decrypt(c.password), sslKey: c.sslKey && decrypt(c.sslKey), c };
  };

  it('carries the secrets in the sealed file and encrypts them again on import', async () => {
    const conn = await stored(owner);
    await prisma.schedule.create({ data: { connectionId: conn.id, name: 'nightly', frequency: 'DAILY', cronExpression: '0 3 * * *' } });
    await prisma.notificationSettings.create({ data: { userId: owner, smtpHost: 'smtp.example.com', smtpPass: encrypt('SMTP-PW') } });

    const file = await exportBundle(owner, PASS);
    expect(file.subarray(0, 8).toString()).toBe('DBBUNDL2');
    expect(file.toString('latin1')).not.toContain('OWNER-DB-PASSWORD');

    expect(await importBundle(other, file, PASS)).toEqual({ connections: 1, schedules: 1 });
    expect(await plain(other)).toMatchObject({ host: '203.0.113.9', password: 'OWNER-DB-PASSWORD', sslKey: 'TLS-KEY' });
    const n = await prisma.notificationSettings.findUniqueOrThrow({ where: { userId: other } });
    expect(decrypt(n.smtpPass!)).toBe('SMTP-PW');
  });

  it('never stores a ciphertext from a bundle, so import cannot decrypt another account\'s secret', async () => {
    const victim = await stored(owner);
    const bundle = { version: 2, connections: [{ name: 'x', type: 'POSTGRESQL', host: '203.0.113.9', port: 5432, username: victim.password, password: 'p', database: 'd' }], schedules: [] };
    await importBundle(other, oldFormatBundle(bundle, PASS), PASS);
    const { c } = await plain(other);
    // Displayed as the ciphertext it was given, not the owner's password
    expect(decrypt(c.username)).toBe(victim.password);
  });

  it('takes bundles from earlier versions (ciphertext inside) only from the install owner', async () => {
    const victim = await stored(owner);
    const bundle = { version: 1, connections: [{ name: 'x', type: 'POSTGRESQL', host: victim.host, port: 5432, username: victim.password, password: victim.password, database: victim.database }], schedules: [] };
    await expect(importBundle(other, oldFormatBundle(bundle, PASS), PASS)).rejects.toThrow(/older DbBackup version/);
    expect(await prisma.connection.count({ where: { userId: other } })).toBe(0);

    await importBundle(owner, oldFormatBundle(bundle, PASS), PASS);
    expect(await prisma.connection.count({ where: { userId: owner } })).toBe(2);
  });

  it('checks every destination before storing anything', async () => {
    const bundle = { version: 2, connections: [
      { name: 'ok', type: 'POSTGRESQL', host: '203.0.113.9', port: 5432, username: 'u', password: 'p', database: 'd' },
      { name: 'local', type: 'POSTGRESQL', host: '127.0.0.1', port: 5432, username: 'u', password: 'p', database: 'd' },
    ], schedules: [] };
    await expect(importBundle(other, oldFormatBundle(bundle, PASS), PASS)).rejects.toMatchObject({ code: 'DESTINATION_REFUSED' });
    expect(await prisma.connection.count({ where: { userId: other } })).toBe(0);
  });
});
