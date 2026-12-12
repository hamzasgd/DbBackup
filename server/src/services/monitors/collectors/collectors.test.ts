import { describe, it, expect } from 'vitest';
import { mysqlReadings, replicaStatus, type MySQLSnapshot, type ProcessRow } from './mysql';
import { postgresReadings } from './postgres';
import { mongoReadings } from './mongo';
import { redisReadings } from './redis';
import { errorText, roundTrip } from './types';
import { parseRedisInfo } from '../../engines/nosql.engine';

const proc = (id: number, user: string, command: string, time = 0, info: string | null = null): ProcessRow =>
  ({ ID: id, USER: user, HOST: 'h', DB: 'shop', COMMAND: command, TIME: time, STATE: null, INFO: info });

describe('mysqlReadings', () => {
  const base = {
    status: { Threads_connected: '143', Max_used_connections: '150', Connection_errors_max_connections: '7', Aborted_connects: '2' },
    maxConnections: 151,
    ownId: 1,
    processes: [
      proc(1, 'dbbackup', 'Query', 0, 'SELECT ...'),
      ...Array.from({ length: 100 }, (_, i) => proc(10 + i, 'app', 'Sleep')),
      ...Array.from({ length: 40 }, (_, i) => proc(200 + i, 'report', 'Sleep')),
      proc(300, 'app', 'Query', 75, 'SELECT * FROM orders'),
      proc(301, 'report', 'Query', 12, 'SELECT count(*) FROM items'),
      proc(5, 'event_scheduler', 'Daemon', 9999),
    ],
  };

  it('counts connections less its own, against max_connections, with who holds them', () => {
    const r = mysqlReadings(base, ['CONNECTIONS'], {}).get('CONNECTIONS')!;
    expect(r.detail).toMatchObject({ connected: 142, max: 151, maxUsed: 150, refused: 0, refusedTotal: 7, limitedView: false });
    expect(r.value).toBeCloseTo(94, 0);
    expect((r.detail!.topUsers as { user: string }[])[0]).toEqual({ user: 'app', count: 101 });
    expect(r.floor).toBeUndefined();
  });

  it('raises to at least WARNING when connections were refused since the last check', () => {
    const r = mysqlReadings(base, ['CONNECTIONS'], { CONNECTIONS: { refusedTotal: 4 } }).get('CONNECTIONS')!;
    expect(r.detail!.refused).toBe(3);
    expect(r.floor).toBe('WARNING');
  });

  it('says when PROCESSLIST shows only some sessions (no PROCESS privilege)', () => {
    const r = mysqlReadings({ ...base, processes: [proc(1, 'dbbackup', 'Query')] }, ['CONNECTIONS'], {}).get('CONNECTIONS')!;
    expect(r.detail!.limitedView).toBe(true);
  });

  it('finds the longest running statement, leaving out idle threads, daemons and its own', () => {
    const r = mysqlReadings(base, ['LONG_QUERIES'], {}).get('LONG_QUERIES')!;
    expect(r.value).toBe(75);
    expect(r.detail!.running).toBe(2);
    expect((r.detail!.queries as { id: number; query: string }[]).map((q) => q.id)).toEqual([300, 301]);
  });

  it('is 0 when nothing runs, and cuts query text to 200 characters', () => {
    expect(mysqlReadings({ ...base, processes: [] }, ['LONG_QUERIES'], {}).get('LONG_QUERIES')!.value).toBe(0);
    const long = mysqlReadings({ ...base, processes: [proc(9, 'a', 'Query', 3, 'x'.repeat(500))] }, ['LONG_QUERIES'], {}).get('LONG_QUERIES')!;
    expect((long.detail!.queries as { query: string }[])[0].query).toHaveLength(200);
  });

  it('reads only the kinds asked for', () => {
    expect([...mysqlReadings(base, ['LONG_QUERIES'], {}).keys()]).toEqual(['LONG_QUERIES']);
  });
});

describe('postgresReadings', () => {
  const snap = {
    maxConnections: 100,
    reserved: 3,
    sessions: [
      { usename: 'app', state: 'idle', count: 60 },
      { usename: 'app', state: 'active', count: 5 },
      { usename: 'report', state: 'idle in transaction', count: '13' },
    ],
    active: [
      { pid: 7, usename: 'app', datname: 'shop', seconds: '3.4', query: 'SELECT 1', wait: null },
      { pid: 8, usename: 'report', datname: 'shop', seconds: 400.2, query: '<insufficient privilege>', wait: 'Lock' },
    ],
  };
  it('counts client sessions against max_connections less the reserved ones', () => {
    const r = postgresReadings(snap, ['CONNECTIONS']).get('CONNECTIONS')!;
    expect(r.detail).toMatchObject({ connected: 78, max: 97, states: { idle: 60, active: 5, 'idle in transaction': 13 } });
    expect(r.value).toBeCloseTo(80.4, 1);
    expect((r.detail!.topUsers as { user: string; count: number }[])[0]).toEqual({ user: 'app', count: 65 });
  });
  it('finds the longest active statement and notes hidden query text', () => {
    const r = postgresReadings(snap, ['LONG_QUERIES']).get('LONG_QUERIES')!;
    expect(r.value).toBe(400);
    expect(r.detail!.limitedView).toBe(true);
  });
});

describe('redisReadings', () => {
  it('counts clients less its own against maxclients', () => {
    const info = parseRedisInfo('# Clients\r\nconnected_clients:9001\r\nblocked_clients:2\r\nmaxclients:10000\r\n# Stats\r\nrejected_connections:4\r\n');
    const r = redisReadings(info, ['CONNECTIONS']).get('CONNECTIONS')!;
    expect(r.value).toBe(90);
    expect(r.detail).toMatchObject({ connected: 9000, max: 10000, blocked: 2, refusedTotal: 4 });
  });
  it('cannot rate without maxclients', () => {
    const r = redisReadings({ connected_clients: '5' }, ['CONNECTIONS']).get('CONNECTIONS')!;
    expect(r.value).toBeNull();
    expect(r.error).toMatch(/maxclients/);
  });
});

describe('errorText', () => {
  it('marks a missing privilege', () => {
    expect(errorText(Object.assign(new Error('Access denied; you need the PROCESS privilege'), { errno: 1227 }))).toMatch(/^Permission denied/);
    expect(errorText(Object.assign(new Error('permission denied for table'), { code: '42501' }))).toMatch(/^Permission denied/);
    expect(errorText(new Error('connect ETIMEDOUT'))).toBe('connect ETIMEDOUT');
  });
});

import { missRate, sizeGrowth } from './types';

describe('mysqlReadings (database health)', () => {
  const snap: MySQLSnapshot = {
    status: {
      Threads_connected: '5', Innodb_row_lock_current_waits: '2', Slow_queries: '130', Innodb_buffer_pool_reads: '1500',
      Innodb_buffer_pool_read_requests: '101000', Open_files: '900',
    },
    maxConnections: 100,
    ownId: 1,
    processes: [
      proc(1, 'dbbackup', 'Query', 0, 'SELECT ...'),
      { ...proc(20, 'app', 'Query', 40, 'SELECT * FROM orders'), STATE: 'Waiting for table metadata lock' },
      { ...proc(21, 'dba', 'Query', 41, 'ALTER TABLE orders ADD x INT'), STATE: 'altering table' },
    ],
    openFilesLimit: 1000,
    longQueryTime: 10,
    deadlocksTotal: 12,
    sizeBytes: 1000,
    replica: null,
    now: 0,
  };
  const prev = {
    DEADLOCKS: { total: 10 }, SLOW_QUERIES: { total: 100 },
    CACHE_MISS: { readsTotal: 1000, requestsTotal: 1000 },
  };
  const read = (kinds: Parameters<typeof mysqlReadings>[1], s: Partial<MySQLSnapshot> = {}) =>
    mysqlReadings({ ...snap, ...s }, kinds, prev);

  it('counts row lock waits and statements queued behind a metadata lock', () => {
    const r = read(['LOCK_WAITS']).get('LOCK_WAITS')!;
    expect(r.value).toBe(3);
    expect(r.detail).toMatchObject({ rowLockWaits: 2, tableLockWaits: 1 });
    expect((r.detail!.queries as { id: number }[]).map((q) => q.id)).toEqual([20]);
  });
  it('counts deadlocks and slow queries since the last check', () => {
    const r = read(['DEADLOCKS', 'SLOW_QUERIES']);
    expect(r.get('DEADLOCKS')!.value).toBe(2);
    expect(r.get('SLOW_QUERIES')).toMatchObject({ value: 30, detail: { total: 130, longQueryTime: 10 } });
  });
  it('cannot count deadlocks where the server does not', () => {
    expect(read(['DEADLOCKS'], { deadlocksTotal: null }).get('DEADLOCKS')!.error).toMatch(/lock_deadlocks/);
  });
  it('rates reads from disk on the counters\' growth', () => {
    expect(read(['CACHE_MISS']).get('CACHE_MISS')!.value).toBe(0.5);
  });
  it('rates open files against the limit', () => {
    expect(read(['OPEN_FILES']).get('OPEN_FILES')).toMatchObject({ value: 90, detail: { open: 900, max: 1000 } });
  });
  it('replication: not used without replication, critical when a thread stopped', () => {
    expect(read(['REPLICATION_LAG']).get('REPLICATION_LAG')).toMatchObject({ value: null, notApplicable: true });
    const ok = read(['REPLICATION_LAG'], { replica: { Replica_IO_Running: 'Yes', Replica_SQL_Running: 'Yes', Seconds_Behind_Source: 42, Source_Host: 'db1', Source_Port: 3306 } }).get('REPLICATION_LAG')!;
    expect(ok).toMatchObject({ value: 42, detail: { role: 'replica', source: 'db1:3306' } });
    expect(ok.floor).toBeUndefined();
    const stopped = read(['REPLICATION_LAG'], { replica: { Slave_IO_Running: 'Yes', Slave_SQL_Running: 'No', Seconds_Behind_Master: null, Last_SQL_Error: 'Duplicate entry' } }).get('REPLICATION_LAG')!;
    expect(stopped).toMatchObject({ value: 0, floor: 'CRITICAL', detail: { stopped: 'SQL thread No', lastError: 'Duplicate entry' } });
  });
  it('a failed extra read makes only its monitor unknown', () => {
    const r = read(['REPLICATION_LAG', 'OPEN_FILES'], { errors: { REPLICATION_LAG: 'Permission denied: need REPLICATION CLIENT' } });
    expect(r.get('REPLICATION_LAG')!.error).toMatch(/REPLICATION CLIENT/);
    expect(r.get('OPEN_FILES')!.value).toBe(90);
  });
});

describe('postgresReadings (database health)', () => {
  const base = { maxConnections: 100, reserved: 3, sessions: [], active: [], now: 0 };
  it('lists lock waits with who blocks them, and the oldest idle transaction', () => {
    const r = postgresReadings({
      ...base,
      lockWaits: [{ pid: 9, usename: 'app', datname: 'shop', seconds: 12, query: 'UPDATE t', wait: 'Lock', blockedBy: [7] }],
      idleInTx: [{ pid: 7, usename: 'report', datname: 'shop', seconds: 700.4, query: 'BEGIN; UPDATE t', wait: null }],
    }, ['LOCK_WAITS', 'PG_IDLE_IN_TX']);
    expect(r.get('LOCK_WAITS')!.value).toBe(1);
    expect((r.get('LOCK_WAITS')!.detail!.queries as { blockedBy: number[] }[])[0].blockedBy).toEqual([7]);
    expect(r.get('PG_IDLE_IN_TX')!.value).toBe(700);
  });
  it('deadlocks and reads from disk from pg_stat_database', () => {
    const r = postgresReadings({ ...base, dbStats: { blks_hit: '99000', blks_read: '2000', deadlocks: '4' } }, ['DEADLOCKS', 'CACHE_MISS'],
      { DEADLOCKS: { total: 1 }, CACHE_MISS: { readsTotal: 1000, requestsTotal: 51000 } });
    expect(r.get('DEADLOCKS')!.value).toBe(3);
    expect(r.get('CACHE_MISS')!.value).toBe(2);
  });
  it('transaction ID age as a share of 2^31', () => {
    expect(postgresReadings({ ...base, wraparound: { age: 2 ** 30, datname: 'shop' } }, ['PG_WRAPAROUND']).get('PG_WRAPAROUND'))
      .toMatchObject({ value: 50, detail: { database: 'shop' } });
  });
  it('replication as a standby, a primary with replicas, or neither', () => {
    const r = (replication: Parameters<typeof postgresReadings>[0]['replication']) => postgresReadings({ ...base, replication }, ['REPLICATION_LAG']).get('REPLICATION_LAG')!;
    expect(r({ role: 'primary', replicas: [] }).notApplicable).toBe(true);
    expect(r({ role: 'standby', lag: 12.6, receiving: true })).toMatchObject({ value: 13, detail: { role: 'standby' } });
    expect(r({ role: 'standby', lag: null, receiving: false }).floor).toBe('CRITICAL');
    expect(r({ role: 'primary', replicas: [{ name: 'r1', addr: '10.0.0.2', state: 'streaming', lag: 4 }, { name: 'r2', addr: null, state: 'catchup', lag: 90 }] }))
      .toMatchObject({ value: 90, floor: 'WARNING' });
  });
});

describe('redisReadings (memory)', () => {
  it('rates memory against maxmemory, and an eviction is at least a warning', () => {
    const r = redisReadings({ used_memory: '850', maxmemory: '1000', maxmemory_policy: 'allkeys-lru', evicted_keys: '12' }, ['REDIS_MEMORY'], { REDIS_MEMORY: { evictedTotal: 10 } }).get('REDIS_MEMORY')!;
    expect(r).toMatchObject({ value: 85, floor: 'WARNING', detail: { evicted: 2, policy: 'allkeys-lru' } });
  });
  it('does not apply without maxmemory', () => {
    expect(redisReadings({ used_memory: '850', maxmemory: '0' }, ['REDIS_MEMORY']).get('REDIS_MEMORY')!.notApplicable).toBe(true);
  });
});

describe('sizeGrowth', () => {
  const H = 3_600_000;
  it('keeps one point an hour and rates once 24 hours are covered', () => {
    let detail: Record<string, unknown> | undefined;
    let r = sizeGrowth(1000, detail, 0);
    expect(r.value).toBeNull();
    expect(r.error).toMatch(/0 h so far/);
    detail = r.detail;
    for (let h = 1; h <= 24; h++) {
      r = sizeGrowth(1000 + h * 10, detail, h * H);
      detail = r.detail;
      // a reading inside the hour adds no point
      detail = sizeGrowth(1000 + h * 10, detail, h * H + 60_000).detail;
    }
    expect(r.value).toBeCloseTo(24, 0);
    expect(r.detail).toMatchObject({ sizeBytes: 1240, sizeBefore: 1000, bytesPerDay: 240 });
    expect((detail!.points as unknown[]).length).toBe(25);
    // Points older than 26 hours are dropped
    expect((sizeGrowth(2000, detail, 40 * H).detail!.points as unknown[]).length).toBeLessThan(25);
  });
});

describe('missRate', () => {
  it('needs a previous reading, and enough reads to judge', () => {
    expect(missRate(10, 100, null).error).toMatch(/next check/);
    expect(missRate(20, 500, { readsTotal: 10, requestsTotal: 100 }).value).toBe(0);
    expect(missRate(110, 2100, { readsTotal: 10, requestsTotal: 100 }).value).toBe(5);
    // counters reset by a restart
    expect(missRate(50, 2000, { readsTotal: 1000, requestsTotal: 90000 }).value).toBe(2.5);
  });
});

describe('replicaStatus', () => {
  const fail = (errno: number, message: string) => Object.assign(new Error(message), { errno });
  const server = (answers: Record<string, () => unknown>) => {
    const asked: string[] = [];
    const run = async (sql: string) => { asked.push(sql); return answers[sql]() as Record<string, string>[]; };
    return { asked, run };
  };

  it('reads SHOW REPLICA STATUS, and is null on a server that is not a replica', async () => {
    const s = server({ 'SHOW REPLICA STATUS': () => [] });
    expect(await replicaStatus(s.run)).toBeNull();
    expect(s.asked).toEqual(['SHOW REPLICA STATUS']);
  });

  it('falls back to SHOW SLAVE STATUS on a server that does not know the new words', async () => {
    const s = server({
      'SHOW REPLICA STATUS': () => { throw fail(1064, 'You have an error in your SQL syntax'); },
      'SHOW SLAVE STATUS': () => [{ Seconds_Behind_Master: 3 }],
    });
    expect(await replicaStatus(s.run)).toEqual({ Seconds_Behind_Master: 3 });
  });

  it('keeps the real reason, rather than the syntax error of the old words on MySQL 8.4', async () => {
    const s = server({
      'SHOW REPLICA STATUS': () => { throw fail(1227, 'Access denied; you need (at least one of) the SUPER, REPLICATION CLIENT privilege(s)'); },
      'SHOW SLAVE STATUS': () => { throw fail(1064, 'You have an error in your SQL syntax'); },
    });
    const e = await replicaStatus(s.run).catch((x: unknown) => x);
    expect(errorText(e)).toMatch(/^Permission denied: .*REPLICATION CLIENT/);
    expect(s.asked).toEqual(['SHOW REPLICA STATUS']);
  });
});

describe('mongoReadings', () => {
  const status = {
    connections: { current: 41, available: 59, active: 3 },
    wiredTiger: { cache: { 'bytes currently in the cache': 900, 'maximum bytes configured': 1000, 'tracked dirty bytes in the cache': 50 } },
  };
  it('counts connections, less its own, against open plus available', () => {
    expect(mongoReadings(status, ['CONNECTIONS']).get('CONNECTIONS')).toEqual({ value: 40, detail: { connected: 40, max: 100, active: 3 } });
    expect(mongoReadings({}, ['CONNECTIONS']).get('CONNECTIONS')!.error).toMatch(/did not report/);
  });
  it('rates the cache fill, with too much unwritten data a warning', () => {
    const r = mongoReadings(status, ['MONGO_CACHE']).get('MONGO_CACHE')!;
    expect(r).toMatchObject({ value: 90, detail: { used: 900, max: 1000, dirty: 50, dirtyPercent: 5 } });
    expect(r.floor).toBeUndefined();
    const dirty = { ...status, wiredTiger: { cache: { ...status.wiredTiger.cache, 'tracked dirty bytes in the cache': 250 } } };
    expect(mongoReadings(dirty, ['MONGO_CACHE']).get('MONGO_CACHE')!.floor).toBe('WARNING');
  });
  it('does not apply without WiredTiger', () => {
    expect(mongoReadings({ connections: status.connections }, ['MONGO_CACHE']).get('MONGO_CACHE')!.notApplicable).toBe(true);
  });
  it('marks a missing role', () => {
    expect(errorText(Object.assign(new Error('not authorized on admin to execute command { serverStatus: 1 }'), { code: 13, codeName: 'Unauthorized' })))
      .toMatch(/^Permission denied: not authorized/);
  });
});

describe('postgresReadings (dead rows)', () => {
  const base = { maxConnections: 100, reserved: 3, sessions: [], active: [] };
  it('rates the table with the largest share of dead rows', () => {
    const r = postgresReadings({
      ...base,
      deadTuples: [
        { schema: 'public', table: 'logs', live: 90_000, dead: 10_000, lastVacuum: null },
        { schema: 'public', table: 'orders', live: 30_000, dead: 20_000, lastVacuum: '2026-12-12T10:00:00Z' },
      ],
    }, ['PG_DEAD_TUPLES']).get('PG_DEAD_TUPLES')!;
    expect(r.value).toBe(40);
    expect((r.detail!.tables as { table: string }[]).map((t) => t.table)).toEqual(['public.orders', 'public.logs']);
  });
  it('is 0 without a table big enough, and keeps an error to itself', () => {
    expect(postgresReadings({ ...base, deadTuples: [] }, ['PG_DEAD_TUPLES']).get('PG_DEAD_TUPLES')).toEqual({ value: 0, detail: { tables: [] } });
    expect(postgresReadings({ ...base, deadTuples: null, errors: { PG_DEAD_TUPLES: 'boom' } }, ['PG_DEAD_TUPLES']).get('PG_DEAD_TUPLES')!.error).toBe('boom');
  });
});

describe('roundTrip', () => {
  it('is the middle of three timings, in ms', async () => {
    const waits = [30, 5, 15];
    const r = await roundTrip(() => new Promise((ok) => setTimeout(ok, waits.shift())));
    const checks = (r.detail as { checks: number[] }).checks;
    expect(checks).toHaveLength(3);
    expect(r.value).toBe([...checks].sort((a, b) => a - b)[1]);
    expect(r.value).toBeGreaterThanOrEqual(13);
    expect(r.value).toBeLessThan(30);
  });
  it('is the error when the query fails', async () => {
    expect(await roundTrip(async () => { throw new Error('gone away'); })).toEqual({ value: null, error: 'gone away' });
  });
});
