import { describe, it, expect } from 'vitest';
import * as mysql2 from 'mysql2/promise';
import { Client as PgClient } from 'pg';
import { Redis } from 'ioredis';
import { collectMySQL } from '../../services/monitors/collectors/mysql';
import { collectPostgres } from '../../services/monitors/collectors/postgres';
import { collectRedis } from '../../services/monitors/collectors/redis';
import { MARIADB, PG, REDIS, engineConfig, myAdmin, uniq } from './helpers';

/** The monitor collectors against real servers: counts move with real sessions, and slow statements are seen. */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!MARIADB)('MySQL/MariaDB monitors', () => {
  const cfg = engineConfig('MARIADB', MARIADB!, 'mysql');
  const open = () => mysql2.createConnection({
    host: MARIADB!.hostname, port: Number(MARIADB!.port), user: decodeURIComponent(MARIADB!.username), password: decodeURIComponent(MARIADB!.password),
  });

  it('counts the open connections, less its own, against max_connections', async () => {
    const before = (await collectMySQL(cfg, ['CONNECTIONS'], {})).get('CONNECTIONS')!;
    const extra = await Promise.all(Array.from({ length: 10 }, open));
    try {
      const after = (await collectMySQL(cfg, ['CONNECTIONS'], {})).get('CONNECTIONS')!;
      const d0 = before.detail as { connected: number; max: number };
      const d1 = after.detail as { connected: number; max: number; limitedView: boolean; topUsers: { user: string; count: number }[] };
      expect(d1.connected - d0.connected).toBeGreaterThanOrEqual(9);
      expect(d1.connected - d0.connected).toBeLessThanOrEqual(11);
      expect(d1.max).toBeGreaterThan(0);
      expect(after.value).toBeCloseTo((d1.connected / d1.max) * 100, 0);
      expect(d1.limitedView).toBe(false);
      expect(d1.topUsers[0].count).toBeGreaterThanOrEqual(10);
    } finally {
      await Promise.all(extra.map((c) => c.end()));
    }
  });

  it('sees a slow statement in another session', async () => {
    const c = await open();
    try {
      const slow = c.query('SELECT SLEEP(4) AS monitor_e2e_probe');
      await sleep(2500);
      const r = (await collectMySQL(cfg, ['LONG_QUERIES'], {})).get('LONG_QUERIES')!;
      expect(r.value).toBeGreaterThanOrEqual(2);
      const q = (r.detail as { queries: { query: string }[] }).queries;
      expect(q.some((x) => x.query.includes('monitor_e2e_probe'))).toBe(true);
      await slow;
    } finally {
      await c.end();
    }
  });

  it('without PROCESS, says it sees only its own sessions', async () => {
    const user = uniq('mon_e2e');
    await myAdmin((c) => c.query(`CREATE USER '${user}'@'%' IDENTIFIED BY 'pw-Mon1tor'`));
    const others = await Promise.all(Array.from({ length: 3 }, open));
    try {
      const limited = engineConfig('MARIADB', MARIADB!, 'mysql', { username: user, password: 'pw-Mon1tor', database: '' });
      const r = (await collectMySQL(limited, ['CONNECTIONS', 'LONG_QUERIES'], {})).get('CONNECTIONS')!;
      expect((r.detail as { limitedView: boolean }).limitedView).toBe(true);
      expect(r.value).toBeGreaterThan(0);
    } finally {
      await Promise.all(others.map((c) => c.end()));
      await myAdmin((c) => c.query(`DROP USER '${user}'@'%'`));
    }
  });
});

describe.skipIf(!PG)('PostgreSQL monitors', () => {
  const cfg = engineConfig('POSTGRESQL', PG!, 'postgres');
  const open = async () => {
    const c = new PgClient({ host: PG!.hostname, port: Number(PG!.port), user: decodeURIComponent(PG!.username), password: decodeURIComponent(PG!.password), database: 'postgres' });
    await c.connect();
    return c;
  };

  it('counts client sessions, less its own, against the connections ordinary users may use', async () => {
    const before = (await collectPostgres(cfg, ['CONNECTIONS'])).get('CONNECTIONS')!;
    const extra = await Promise.all(Array.from({ length: 10 }, open));
    try {
      const after = (await collectPostgres(cfg, ['CONNECTIONS'])).get('CONNECTIONS')!;
      const d0 = before.detail as { connected: number };
      const d1 = after.detail as { connected: number; max: number; maxConnections: number; reserved: number; states: Record<string, number> };
      expect(d1.connected - d0.connected).toBe(10);
      expect(d1.max).toBe(d1.maxConnections - d1.reserved);
      expect(d1.states.idle).toBeGreaterThanOrEqual(10);
    } finally {
      await Promise.all(extra.map((c) => c.end()));
    }
  });

  it('sees a slow statement in another session', async () => {
    const c = await open();
    try {
      const slow = c.query('SELECT pg_sleep(4) AS monitor_e2e_probe');
      await sleep(2500);
      const r = (await collectPostgres(cfg, ['LONG_QUERIES'])).get('LONG_QUERIES')!;
      expect(r.value).toBeGreaterThanOrEqual(2);
      expect((r.detail as { queries: { query: string }[] }).queries.some((q) => q.query.includes('monitor_e2e_probe'))).toBe(true);
      await slow;
    } finally {
      await c.end();
    }
  });
});

describe.skipIf(!REDIS)('Redis monitors', () => {
  const cfg = engineConfig('REDIS', REDIS!, '0');

  it('counts clients, less its own, against maxclients through redis-cli', async () => {
    const before = (await collectRedis(cfg, ['CONNECTIONS'])).get('CONNECTIONS')!;
    const extra = Array.from({ length: 5 }, () => new Redis(REDIS!.toString()));
    try {
      await Promise.all(extra.map((r) => r.ping()));
      const after = (await collectRedis(cfg, ['CONNECTIONS'])).get('CONNECTIONS')!;
      const d0 = before.detail as { connected: number };
      const d1 = after.detail as { connected: number; max: number };
      expect(d1.connected - d0.connected).toBe(5);
      expect(d1.max).toBeGreaterThan(0);
    } finally {
      extra.forEach((r) => r.disconnect());
    }
  });
});
