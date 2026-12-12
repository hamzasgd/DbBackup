import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as mysql2 from 'mysql2/promise';
import { Client as PgClient } from 'pg';
import { Redis } from 'ioredis';
import { collectMySQL } from '../../services/monitors/collectors/mysql';
import { collectPostgres } from '../../services/monitors/collectors/postgres';
import { collectRedis } from '../../services/monitors/collectors/redis';
import { collectMongo } from '../../services/monitors/collectors/mongo';
import { errorText } from '../../services/monitors/collectors/types';
import { MongoClient } from 'mongodb';
import { MARIADB, MONGO, PG, REDIS, engineConfig, myAdmin, pgCreateDb, pgDropDb, uniq } from './helpers';

/** The monitor collectors against real servers: counts move with real sessions, and slow statements are seen. */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!MARIADB)('MySQL/MariaDB monitors', () => {
  const cfg = engineConfig('MARIADB', MARIADB!, 'mysql');
  const open = () => mysql2.createConnection({
    host: MARIADB!.hostname, port: Number(MARIADB!.port), user: decodeURIComponent(MARIADB!.username), password: decodeURIComponent(MARIADB!.password),
  });

  it('counts the open connections, less its own, against max_connections', async () => {
    const first = await collectMySQL(cfg, ['CONNECTIONS', 'LATENCY'], {});
    expect((first.get('LATENCY')!.detail as { checks: number[] }).checks).toHaveLength(3);
    expect(first.get('LATENCY')!.value).toBeLessThan(500);
    const before = first.get('CONNECTIONS')!;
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

describe.skipIf(!MARIADB)('MySQL/MariaDB health monitors', () => {
  const db = uniq('e2e_mon');
  const cfg = engineConfig('MARIADB', MARIADB!, db);
  const open = () => mysql2.createConnection({
    host: MARIADB!.hostname, port: Number(MARIADB!.port), user: decodeURIComponent(MARIADB!.username), password: decodeURIComponent(MARIADB!.password), database: db,
  });

  beforeAll(async () => {
    await myAdmin((c) => c.query(`CREATE DATABASE \`${db}\`; CREATE TABLE \`${db}\`.t (id INT PRIMARY KEY, v INT) ENGINE=InnoDB; INSERT INTO \`${db}\`.t VALUES (1,0),(2,0)`));
  });
  afterAll(async () => {
    await myAdmin((c) => c.query(`DROP DATABASE IF EXISTS \`${db}\``));
  });

  it('sees a statement waiting for a row lock', async () => {
    const a = await open();
    const b = await open();
    try {
      await a.query('START TRANSACTION');
      await a.query('UPDATE t SET v = 1 WHERE id = 1');
      const waiting = b.query('UPDATE t SET v = 2 WHERE id = 1').catch(() => undefined);
      await sleep(500);
      const r = (await collectMySQL(cfg, ['LOCK_WAITS'], {})).get('LOCK_WAITS')!;
      expect(r.value).toBeGreaterThanOrEqual(1);
      expect((r.detail as { rowLockWaits: number }).rowLockWaits).toBeGreaterThanOrEqual(1);
      await a.query('ROLLBACK');
      await waiting;
    } finally {
      await a.end();
      await b.end();
    }
  });

  it('counts a deadlock since the last check', async () => {
    const first = (await collectMySQL(cfg, ['DEADLOCKS'], {})).get('DEADLOCKS')!;
    const a = await open();
    const b = await open();
    try {
      await a.query('START TRANSACTION');
      await b.query('START TRANSACTION');
      await a.query('UPDATE t SET v = v + 1 WHERE id = 1');
      await b.query('UPDATE t SET v = v + 1 WHERE id = 2');
      const x = a.query('UPDATE t SET v = v + 1 WHERE id = 2').catch((e: Error) => e);
      await sleep(200);
      const y = b.query('UPDATE t SET v = v + 1 WHERE id = 1').catch((e: Error) => e);
      const results = await Promise.all([x, y]);
      expect(results.some((r) => r instanceof Error && /deadlock/i.test(r.message))).toBe(true);
      await a.query('ROLLBACK');
      await b.query('ROLLBACK');
    } finally {
      await a.end();
      await b.end();
    }
    const after = (await collectMySQL(cfg, ['DEADLOCKS'], { DEADLOCKS: first.detail })).get('DEADLOCKS')!;
    expect(after.value).toBeGreaterThanOrEqual(1);
  });

  it('counts slow queries, reads cache misses, open files and size, and says replication is not used', async () => {
    const first = await collectMySQL(cfg, ['SLOW_QUERIES', 'CACHE_MISS', 'OPEN_FILES', 'DB_SIZE_GROWTH', 'REPLICATION_LAG'], {});
    expect(first.get('CACHE_MISS')!.error).toMatch(/next check/);
    expect(first.get('OPEN_FILES')!.value).toBeGreaterThan(0);
    expect((first.get('DB_SIZE_GROWTH')!.detail as { sizeBytes: number }).sizeBytes).toBeGreaterThan(0);
    expect(first.get('DB_SIZE_GROWTH')!.error).toMatch(/24 hours/);
    expect(first.get('REPLICATION_LAG')!.notApplicable).toBe(true);
    const c = await open();
    try {
      await c.query('SET SESSION long_query_time = 0.1');
      await c.query('SELECT SLEEP(0.3)');
    } finally {
      await c.end();
    }
    const prev = Object.fromEntries([...first].map(([k, v]) => [k, v.detail]));
    const second = await collectMySQL(cfg, ['SLOW_QUERIES', 'CACHE_MISS'], prev);
    expect(second.get('SLOW_QUERIES')!.value).toBeGreaterThanOrEqual(1);
    expect(second.get('CACHE_MISS')!.value).toBeGreaterThanOrEqual(0);
  });
});

describe.skipIf(!PG)('PostgreSQL health monitors', () => {
  const db = uniq('e2e_mon');
  const cfg = engineConfig('POSTGRESQL', PG!, db);
  const open = async () => {
    const c = new PgClient({ host: PG!.hostname, port: Number(PG!.port), user: decodeURIComponent(PG!.username), password: decodeURIComponent(PG!.password), database: db });
    await c.connect();
    return c;
  };
  beforeAll(async () => {
    await pgCreateDb(db);
    const c = await open();
    await c.query('CREATE TABLE t (id int PRIMARY KEY, v int); INSERT INTO t VALUES (1, 0), (2, 0)');
    await c.end();
  });
  afterAll(() => pgDropDb(db));

  it('sees a lock wait with the session blocking it, and the idle transaction holding it', async () => {
    const a = await open();
    const b = await open();
    try {
      await a.query('BEGIN');
      await a.query('UPDATE t SET v = 1 WHERE id = 1');
      const waiting = b.query('UPDATE t SET v = 2 WHERE id = 1').catch(() => undefined);
      await sleep(1500);
      const r = await collectPostgres(cfg, ['LOCK_WAITS', 'PG_IDLE_IN_TX']);
      const lw = r.get('LOCK_WAITS')!;
      expect(lw.value).toBe(1);
      const blockedBy = (lw.detail as { queries: { blockedBy: number[] }[] }).queries[0].blockedBy;
      expect(blockedBy).toHaveLength(1);
      expect(r.get('PG_IDLE_IN_TX')!.value).toBeGreaterThanOrEqual(1);
      await a.query('ROLLBACK');
      await waiting;
    } finally {
      await a.end();
      await b.end();
    }
  });

  it('rates the share of dead rows of the worst big table', async () => {
    const c = await open();
    try {
      await c.query('CREATE TABLE big (id int PRIMARY KEY) WITH (autovacuum_enabled = false)');
      await c.query('INSERT INTO big SELECT g FROM generate_series(1, 20000) g');
      await c.query('DELETE FROM big WHERE id <= 8000');
    } finally {
      await c.end();
    }
    // The statistics reach pg_stat_user_tables shortly after
    let r = (await collectPostgres(cfg, ['PG_DEAD_TUPLES'])).get('PG_DEAD_TUPLES')!;
    for (let i = 0; i < 20 && (r.value ?? 0) < 30; i++) {
      await sleep(500);
      r = (await collectPostgres(cfg, ['PG_DEAD_TUPLES'])).get('PG_DEAD_TUPLES')!;
    }
    expect(r.value).toBeCloseTo(40, 0);
    expect((r.detail as { tables: { table: string; dead: number }[] }).tables[0]).toMatchObject({ table: 'public.big', dead: 8000 });
  });

  it('counts a deadlock, and reads transaction ID age, size and replication', async () => {
    const first = await collectPostgres(cfg, ['DEADLOCKS', 'PG_WRAPAROUND', 'DB_SIZE_GROWTH', 'REPLICATION_LAG', 'CACHE_MISS', 'LATENCY']);
    expect((first.get('LATENCY')!.detail as { checks: number[] }).checks).toHaveLength(3);
    expect(first.get('LATENCY')!.value).toBeLessThan(500);
    expect(first.get('PG_WRAPAROUND')!.value).toBeGreaterThanOrEqual(0);
    expect(first.get('PG_WRAPAROUND')!.value).toBeLessThan(5);
    expect((first.get('DB_SIZE_GROWTH')!.detail as { sizeBytes: number }).sizeBytes).toBeGreaterThan(0);
    expect(first.get('REPLICATION_LAG')!.notApplicable).toBe(true);
    const a = await open();
    const b = await open();
    try {
      await a.query('BEGIN');
      await b.query('BEGIN');
      await a.query('UPDATE t SET v = v + 1 WHERE id = 1');
      await b.query('UPDATE t SET v = v + 1 WHERE id = 2');
      const x = a.query('UPDATE t SET v = v + 1 WHERE id = 2').catch((e: Error) => e);
      await sleep(200);
      const y = b.query('UPDATE t SET v = v + 1 WHERE id = 1').catch((e: Error) => e);
      const results = await Promise.all([x, y]);
      expect(results.some((r) => r instanceof Error && /deadlock/i.test(r.message))).toBe(true);
      await a.query('ROLLBACK').catch(() => undefined);
      await b.query('ROLLBACK').catch(() => undefined);
    } finally {
      await a.end();
      await b.end();
    }
    // pg_stat_database is updated by the stats collector shortly after
    let deadlocks = 0;
    for (let i = 0; i < 20 && deadlocks < 1; i++) {
      await sleep(500);
      deadlocks = (await collectPostgres(cfg, ['DEADLOCKS'], { DEADLOCKS: first.get('DEADLOCKS')!.detail })).get('DEADLOCKS')!.value ?? 0;
    }
    expect(deadlocks).toBeGreaterThanOrEqual(1);
  });
});

describe.skipIf(!REDIS)('Redis memory monitor', () => {
  const cfg = engineConfig('REDIS', REDIS!, '0');
  it('rates memory against maxmemory, and does not apply without it', async () => {
    const r = new Redis(REDIS!.toString());
    const before = String((await r.config('GET', 'maxmemory'))[1]);
    try {
      await r.config('SET', 'maxmemory', '100mb');
      const read = await collectRedis(cfg, ['REDIS_MEMORY', 'LATENCY']);
      expect((read.get('LATENCY')!.detail as { checks: number[] }).checks).toHaveLength(3);
      const on = read.get('REDIS_MEMORY')!;
      expect(on.value).toBeGreaterThan(0);
      expect((on.detail as { max: number }).max).toBe(100 * 1024 * 1024);
      await r.config('SET', 'maxmemory', '0');
      expect((await collectRedis(cfg, ['REDIS_MEMORY'])).get('REDIS_MEMORY')!.notApplicable).toBe(true);
    } finally {
      await r.config('SET', 'maxmemory', before);
      r.disconnect();
    }
  });
});

describe.skipIf(!MONGO)('MongoDB monitors', () => {
  const cfg = engineConfig('MONGODB', MONGO!, 'admin');
  const url = () => `${MONGO!.toString().replace(/\/$/, '')}/?authSource=admin&directConnection=true`;

  beforeAll(async () => {
    // Create the user through the localhost exception on a fresh server (as the backup tests do)
    const bootstrap = new MongoClient(`mongodb://${MONGO!.host}/?directConnection=true`);
    await bootstrap.connect();
    try {
      await bootstrap.db('admin').command({ createUser: decodeURIComponent(MONGO!.username), pwd: decodeURIComponent(MONGO!.password), roles: ['root'] });
    } catch (err) {
      if (!/already exists|requires authentication|not authorized/i.test(String(err))) throw err;
    } finally {
      await bootstrap.close();
    }
  });

  it('counts connections, less its own, and reads the cache', async () => {
    const first = await collectMongo(cfg, ['CONNECTIONS', 'MONGO_CACHE', 'LATENCY']);
    expect(first.get('LATENCY')!.value).toBeGreaterThanOrEqual(0);
    expect(first.get('LATENCY')!.value).toBeLessThan(500);
    const before = (first.get('CONNECTIONS')!.detail as { connected: number; max: number });
    expect(before.max).toBeGreaterThan(before.connected);
    const cache = first.get('MONGO_CACHE')!;
    expect(cache.value).toBeGreaterThanOrEqual(0); // an empty server: a sliver of a cache of gigabytes
    expect(cache.value).toBeLessThan(100);
    const bytes = cache.detail as { used: number; max: number };
    expect(bytes.used).toBeGreaterThan(0);
    expect(bytes.max).toBeGreaterThan(bytes.used);

    const clients = await Promise.all(Array.from({ length: 5 }, async () => {
      const c = new MongoClient(url(), { maxPoolSize: 1 });
      await c.connect();
      await c.db('admin').command({ ping: 1 });
      return c;
    }));
    try {
      const after = ((await collectMongo(cfg, ['CONNECTIONS'])).get('CONNECTIONS')!.detail as { connected: number });
      expect(after.connected).toBeGreaterThanOrEqual(before.connected + 5);
    } finally {
      await Promise.all(clients.map((c) => c.close()));
    }
  });

  it('says a role is missing when the user may not read the server status', async () => {
    const admin = new MongoClient(url());
    await admin.connect();
    const user = uniq('mon_ro');
    try {
      await admin.db('admin').command({ createUser: user, pwd: 'pw-ro-123', roles: [{ role: 'read', db: 'test' }] });
      const e = await collectMongo({ ...cfg, username: user, password: 'pw-ro-123' }, ['CONNECTIONS']).catch((x: unknown) => x);
      expect(errorText(e)).toMatch(/^Permission denied: .*not authorized/i);
    } finally {
      await admin.db('admin').command({ dropUser: user }).catch(() => undefined);
      await admin.close();
    }
  });
});
