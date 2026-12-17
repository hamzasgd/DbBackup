import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { Response } from 'express';
import { DatabaseType } from '@prisma/client';
import { prisma } from '../../config/database';
import { AuthRequest } from '../../middleware/auth.middleware';

process.env.ENCRYPTION_KEY_PRIMARY = process.env.ENCRYPTION_KEY_PRIMARY ?? '3'.repeat(64);

// Names used below resolve only here; nothing goes to a real DNS server
const NAMES: Record<string, string[]> = {
  'db.example.test': ['203.0.113.9'],
  'rebind.example.test': ['203.0.113.10', '127.0.0.1'],
  'mapped.example.test': ['::ffff:127.0.0.1'],
  'queues.example.test': ['192.0.2.50'],
};
vi.mock('dns/promises', () => ({
  default: {
    lookup: async (host: string) => {
      const found = NAMES[host] ?? (host === 'localhost' ? ['127.0.0.1'] : null);
      if (!found) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
      return found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    },
  },
}));

import { encrypt, encryptIfPresent } from '../crypto.service';
import { toEngineConfig } from './connection-config';
import { resetDestinationPolicyCache } from './destination-policy';
import { createConnection } from '../../controllers/connection.controller';
import { connectionSchema } from '../../middleware/validation.schemas';

/** Integration (Postgres): where an account's connections may point. */
// Each stored connection costs several key derivations (encrypt, then decrypt)
describe('connection destination policy', { timeout: 60_000 }, () => {
  const savedRedis = { host: process.env.REDIS_HOST, port: process.env.REDIS_PORT };
  let owner: string;
  let other: string;

  beforeEach(async () => {
    // The app's Redis on a non-loopback address, so the match is not just the loopback rule
    process.env.REDIS_HOST = 'queues.example.test';
    process.env.REDIS_PORT = '6379';
    resetDestinationPolicyCache();
    // The install owner is the oldest account. Created one after the other, both can get the same
    // millisecond, and the tie would go by random id: give the owner a clearly earlier one
    owner = (await prisma.user.create({ data: { email: `own-${Date.now()}@example.com`, name: 'O', passwordHash: 'h', createdAt: new Date(Date.now() - 60_000) } })).id;
    other = (await prisma.user.create({ data: { email: `usr-${Date.now()}@example.com`, name: 'U', passwordHash: 'h' } })).id;
  });
  afterAll(() => {
    process.env.REDIS_HOST = savedRedis.host;
    process.env.REDIS_PORT = savedRedis.port;
    if (savedRedis.host === undefined) delete process.env.REDIS_HOST;
    if (savedRedis.port === undefined) delete process.env.REDIS_PORT;
    resetDestinationPolicyCache();
  });

  const stored = (userId: string, host: string, extra: { port?: number; type?: DatabaseType; sslEnabled?: boolean; sshHost?: string; database?: string; sshPrivateKeyPath?: string } = {}) =>
    prisma.connection.create({
      data: {
        userId, name: host, type: extra.type ?? DatabaseType.POSTGRESQL, host: encrypt(host), port: extra.port ?? 5432,
        database: encrypt(extra.database ?? 'shop'), username: encrypt('u'), password: encrypt('p'), sslEnabled: !!extra.sslEnabled,
        sshEnabled: !!extra.sshHost, sshHost: encryptIfPresent(extra.sshHost), sshPort: 22, sshUsername: encryptIfPresent(extra.sshHost && 'jump'),
        sshPrivateKeyPath: extra.sshPrivateKeyPath ?? null,
      },
    });
  const config = async (userId: string, host: string, extra: Parameters<typeof stored>[2] = {}) => toEngineConfig(await stored(userId, host, extra));

  it('lets the install owner and admins connect to this server', async () => {
    expect((await config(owner, '127.0.0.1')).host).toBe('127.0.0.1');
    expect((await config(owner, 'queues.example.test', { type: DatabaseType.REDIS, port: 6379 })).host).toBe('queues.example.test');
    await prisma.user.update({ where: { id: other }, data: { role: 'ADMIN' } });
    expect((await config(other, 'localhost')).host).toBe('localhost');
  });

  it('refuses this server and the app\'s own services to other accounts', async () => {
    for (const host of ['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1', '0.0.0.0', '169.254.169.254', 'rebind.example.test', 'mapped.example.test']) {
      await expect(config(other, host), host).rejects.toMatchObject({ statusCode: 403, code: 'DESTINATION_REFUSED' });
    }
    await expect(config(other, 'queues.example.test', { type: DatabaseType.REDIS, port: 6379 })).rejects.toThrow(/DbBackup's own Redis/);
    await expect(config(other, '192.0.2.50', { type: DatabaseType.REDIS, port: 6379 })).rejects.toThrow(/DbBackup's own Redis/);
    await expect(config(other, 'nowhere.example.test')).rejects.toThrow(/could not be resolved/);
    // Through SSH, the SSH host is what this server connects to
    await expect(config(other, 'db.internal', { sshHost: '127.0.0.1' })).rejects.toThrow(/SSH host/);
  });

  it('pins a connection without SSL to the address it checked', async () => {
    expect((await config(other, 'db.example.test')).host).toBe('203.0.113.9');
    expect((await config(other, 'db.example.test', { sslEnabled: true })).host).toBe('db.example.test');
    expect((await config(other, '192.0.2.50', { type: DatabaseType.REDIS, port: 6380 })).host).toBe('192.0.2.50'); // another port
    // The database host behind an SSH server is resolved there, not here
    expect((await config(other, 'localhost', { sshHost: 'db.example.test' })).host).toBe('localhost');
  });

  it('refuses a PostgreSQL database name that psql would read as a connection string', async () => {
    // Its host and port would replace the ones checked above
    for (const database of ['host=127.0.0.1 port=5432 dbname=dbbackup', 'postgresql://127.0.0.1:5432/dbbackup', 'postgres://localhost/x', 'dbname=x']) {
      await expect(config(other, 'db.example.test', { database }), database).rejects.toThrow(/not a connection string/);
      await expect(config(owner, 'db.example.test', { database }), database).rejects.toThrow(/not a connection string/);
      expect(connectionSchema.safeParse({ name: 'n', type: 'POSTGRESQL', host: 'db.example.test', port: 5432, username: 'u', database }).success, database).toBe(false);
    }
    // Other engines have no such reading: Redis and MongoDB names may hold "="
    expect((await config(other, 'db.example.test', { type: DatabaseType.MYSQL, port: 3306, database: 'a=b' })).database).toBe('a=b');
    expect(connectionSchema.safeParse({ name: 'n', type: 'POSTGRESQL', host: 'db.example.test', port: 5432, username: 'u', database: 'shop' }).success).toBe(true);
  });

  it('lets only the install owner use an SSH key file on this server', async () => {
    const key = { sshHost: 'db.example.test', sshPrivateKeyPath: '/root/.ssh/id_ed25519' };
    expect((await config(owner, 'db.internal', key)).sshPrivateKeyPath).toBe('/root/.ssh/id_ed25519');
    await expect(config(other, 'db.internal', key)).rejects.toMatchObject({ statusCode: 403, code: 'DESTINATION_REFUSED' });

    const res = { json: vi.fn(), status: vi.fn() } as unknown as Response & { status: ReturnType<typeof vi.fn> };
    res.status.mockReturnValue(res);
    const next = vi.fn();
    const req = { user: { userId: other, email: 'x', role: 'USER' }, ip: '127.0.0.1', headers: {}, params: {}, query: {},
      body: { name: 'k', type: 'MYSQL', host: 'db.internal', port: '3306', username: 'u', password: 'p', database: 'shop',
        sshEnabled: true, sshHost: 'db.example.test', sshUsername: 'jump', sshPrivateKeyPath: '/root/.ssh/id_ed25519' } } as unknown as AuthRequest;
    await createConnection(req, res, next);
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 403, code: 'DESTINATION_REFUSED' });
    // The one stored above, to read its config, is this account's too: count what the request would have saved
    expect(await prisma.connection.count({ where: { userId: other, name: 'k' } })).toBe(0);
  });

  it('refuses to save such a connection', async () => {
    const res = { json: vi.fn(), status: vi.fn() } as unknown as Response & { status: ReturnType<typeof vi.fn> };
    res.status.mockReturnValue(res);
    const next = vi.fn();
    const req = { user: { userId: other, email: 'x', role: 'USER' }, ip: '127.0.0.1', headers: {}, params: {}, query: {},
      body: { name: 'q', type: 'REDIS', host: 'queues.example.test', port: '6379', username: '', password: '', database: '0' } } as unknown as AuthRequest;
    await createConnection(req, res, next);
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 403, code: 'DESTINATION_REFUSED' });
    expect(await prisma.connection.count({ where: { userId: other } })).toBe(0);
  });
});
