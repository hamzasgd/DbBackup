import { describe, it, expect } from 'vitest';
import { mysqlReadings, type ProcessRow } from './mysql';
import { postgresReadings } from './postgres';
import { redisReadings } from './redis';
import { errorText } from './types';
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
