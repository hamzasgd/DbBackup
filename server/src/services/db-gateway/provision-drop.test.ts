import { describe, it, expect, beforeEach, vi } from 'vitest';

type Q = string | { sql: string; timeout?: number };
const query = vi.fn();
const end = vi.fn(async () => undefined);
vi.mock('../engines/connection-factory', () => ({
  ConnectionFactory: {
    createMySQLConnection: vi.fn(async () => ({ connection: { query: (...a: unknown[]) => query(...a), end }, tunnel: null })),
    closeMySQLConnection: vi.fn(async (r: { connection: { end: () => Promise<void> } }) => r.connection.end()),
  },
}));

import { dropBackendUser, ProvisionError } from './provision';

const sqlOf = (q: Q) => (typeof q === 'string' ? q : q.sql);
const config = { type: 'MYSQL' } as never;

describe('dropBackendUser', () => {
  beforeEach(() => {
    query.mockReset();
    end.mockClear();
    query.mockImplementation(async (q: Q) => (sqlOf(q).startsWith('SELECT ID') ? [[{ ID: 41 }, { ID: 42 }]] : [[]]));
  });

  it('limits lock waits, ends the threads the user still runs, then drops it, with a time limit on each', async () => {
    await dropBackendUser(config, 'dbb_abc', '10.0.0.5');
    const sql = query.mock.calls.map((c) => sqlOf(c[0] as Q));
    expect(sql).toEqual([
      'SET SESSION lock_wait_timeout = 15',
      'SELECT ID FROM information_schema.PROCESSLIST WHERE USER = ?',
      'KILL 41',
      'KILL 42',
      'DROP USER IF EXISTS ?@?',
    ]);
    expect(query.mock.calls[1][1]).toEqual(['dbb_abc']);
    const drop = query.mock.calls[4];
    expect(drop[1]).toEqual(['dbb_abc', '10.0.0.5']);
    expect((drop[0] as { timeout: number }).timeout).toBeGreaterThan(0);
    expect(end).toHaveBeenCalled();
  });

  it('still drops the user when it may not list or kill threads', async () => {
    query.mockImplementation(async (q: Q) => {
      const s = sqlOf(q);
      if (s.startsWith('SELECT ID') || s.startsWith('SET')) throw Object.assign(new Error('denied'), { errno: 1227 });
      return [[]];
    });
    await dropBackendUser(config, 'dbb_abc', '%');
    expect(query.mock.calls.map((c) => sqlOf(c[0] as Q))).toContain('DROP USER IF EXISTS ?@?');
  });

  it('reports a DROP USER the database refuses', async () => {
    query.mockImplementation(async (q: Q) => {
      if (sqlOf(q).startsWith('DROP')) throw Object.assign(new Error('Access denied'), { errno: 1227 });
      return [[]];
    });
    await expect(dropBackendUser(config, 'dbb_abc', '%')).rejects.toThrow(/may not create users/);
  });

  it('gives up on a DROP USER that never answers, instead of waiting for ever', async () => {
    query.mockImplementation((q: Q) => (sqlOf(q).startsWith('DROP') ? new Promise(() => undefined) : Promise.resolve([[]])));
    const started = Date.now();
    const err = await dropBackendUser(config, 'dbb_abc', '%', 200).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProvisionError);
    expect((err as Error).message).toMatch(/did not finish dropping it/);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
