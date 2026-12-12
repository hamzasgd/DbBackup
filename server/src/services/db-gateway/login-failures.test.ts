import { describe, it, expect } from 'vitest';
import { prisma } from '../../config/database';
import { flushLoginFailures, recordLoginFailure } from './login-failures';

/** Integration (Postgres): refused gateway logins are written in batches, with the access their name belongs to */
describe('login failures', () => {
  it('writes what is waiting, with the access, connection and owner of a known name', async () => {
    const userId = (await prisma.user.create({ data: { email: `lf-${Date.now()}@example.com`, name: 'L', passwordHash: 'h' } })).id;
    const connectionId = (await prisma.connection.create({
      data: { userId, name: 'C', type: 'MYSQL', host: 'h', port: 3306, username: 'u', password: 'p', database: 'd' },
    })).id;
    const access = await prisma.dbAccess.create({
      data: {
        userId, connectionId, name: 'ali', username: `ali-${Date.now()}`, hashNative: 'x', hashSha2: 'x', database: 'd',
        tables: [], privileges: ['SELECT'], backendUser: 'b', backendHost: '%', backendPassword: 'x',
      },
    });
    await prisma.dbGatewayLoginFailure.deleteMany({});
    recordLoginFailure(access.username, '203.0.113.9', 'wrong password');
    recordLoginFailure('nobody', '203.0.113.9', 'unknown user');
    recordLoginFailure('x'.repeat(40), '203.0.113.10', 'shut out');
    expect(await prisma.dbGatewayLoginFailure.count()).toBe(0); // not yet written
    expect(await flushLoginFailures()).toBe(3);
    const rows = await prisma.dbGatewayLoginFailure.findMany({ orderBy: { reason: 'asc' } });
    expect(rows.map((r) => [r.reason, r.accessId, r.connectionId, r.userId])).toEqual([
      ['shut out', null, null, null],
      ['unknown user', null, null, null],
      ['wrong password', access.id, connectionId, userId],
    ]);
    expect(rows[0].username.length).toBeLessThanOrEqual(33);
    expect(await flushLoginFailures()).toBe(0);
    await prisma.dbGatewayLoginFailure.deleteMany({});
  });
});
