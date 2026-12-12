import type { PoolClient } from 'pg';
import { ConnectionFactory } from '../../engines/connection-factory';
import type { ConnectionConfig } from '../../engines/base.engine';
import type { MonitorKind } from '../registry';
import { counterDelta } from '../evaluate';
import {
  CONNECT_TIMEOUT_MS, STATEMENT_TIMEOUT_MS, errorText, missRate, pct, roundTrip, sizeGrowth, toNum,
  type PrevDetails, type Readings,
} from './types';

export interface PgSessionRow { usename: string | null; state: string | null; count: number | string }
export interface PgActiveRow { pid: number; usename: string | null; datname: string | null; seconds: number | string; query: string | null; wait: string | null; blockedBy?: number[] | null }

export interface PgDeadRow { schema: string; table: string; live: string | number; dead: string | number; lastVacuum: Date | string | null }

/** Tables with fewer rows (live and dead) are left out of dead rows: a few dead in a small table mean nothing */
export const DEAD_TUPLES_MIN_ROWS = 10_000;

/** XIDs PostgreSQL can hand out before it must stop writes */
export const XID_LIMIT = 2 ** 31;

export interface PgSnapshot {
  maxConnections: number;
  reserved: number;
  sessions: PgSessionRow[];
  active: PgActiveRow[];
  lockWaits?: PgActiveRow[];
  idleInTx?: PgActiveRow[];
  dbStats?: { blks_hit: string | number; blks_read: string | number; deadlocks: string | number } | null;
  sizeBytes?: number | null;
  wraparound?: { age: string | number; datname: string } | null;
  /** The tables with the most dead rows for their size, worst first */
  deadTuples?: PgDeadRow[] | null;
  /** Standby: seconds behind (null when caught up); primary: its replicas; neither: not replicating */
  replication?: { role: 'standby'; lag: number | null; receiving: boolean } | { role: 'primary'; replicas: { name: string | null; addr: string | null; state: string | null; lag: number | null }[] } | null;
  errors?: Partial<Record<MonitorKind, string>>;
  now?: number;
}

const asQueries = (rows: PgActiveRow[]) => rows
  .map((r) => ({ id: r.pid, user: r.usename, db: r.datname, seconds: Math.round(toNum(r.seconds) ?? 0), state: r.wait, query: (r.query ?? '').slice(0, 200), ...(r.blockedBy?.length ? { blockedBy: r.blockedBy } : {}) }))
  .sort((a, b) => b.seconds - a.seconds);
const hidden = (qs: { query: string }[]) => qs.some((q) => q.query === '<insufficient privilege>');

/** Turn what was read from a PostgreSQL server into readings. Pure, for tests. */
export function postgresReadings(snap: PgSnapshot, kinds: MonitorKind[], prev: PrevDetails = {}): Readings {
  const out: Readings = new Map();
  const failed = (k: MonitorKind) => {
    const e = snap.errors?.[k];
    if (e) out.set(k, { value: null, error: e });
    return !!e;
  };

  if (kinds.includes('CONNECTIONS')) {
    const max = Math.max(1, snap.maxConnections - snap.reserved);
    const users = new Map<string, number>();
    const states: Record<string, number> = {};
    let connected = 0;
    for (const r of snap.sessions) {
      const n = toNum(r.count) ?? 0;
      connected += n;
      const u = r.usename ?? '(unknown)';
      users.set(u, (users.get(u) ?? 0) + n);
      const s = r.state ?? 'unknown';
      states[s] = (states[s] ?? 0) + n;
    }
    out.set('CONNECTIONS', {
      value: pct(connected, max),
      detail: {
        connected, max, maxConnections: snap.maxConnections, reserved: snap.reserved, states,
        topUsers: [...users.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([user, count]) => ({ user, count })),
      },
    });
  }
  if (kinds.includes('LONG_QUERIES')) {
    const queries = asQueries(snap.active);
    out.set('LONG_QUERIES', { value: queries[0]?.seconds ?? 0, detail: { running: queries.length, queries: queries.slice(0, 5), limitedView: hidden(queries) } });
  }
  if (kinds.includes('LOCK_WAITS') && !failed('LOCK_WAITS')) {
    const q = asQueries(snap.lockWaits ?? []);
    out.set('LOCK_WAITS', { value: q.length, detail: { queries: q.slice(0, 5), limitedView: hidden(q) } });
  }
  if (kinds.includes('PG_IDLE_IN_TX') && !failed('PG_IDLE_IN_TX')) {
    const q = asQueries(snap.idleInTx ?? []);
    out.set('PG_IDLE_IN_TX', { value: q[0]?.seconds ?? 0, detail: { running: q.length, queries: q.slice(0, 5), limitedView: hidden(q) } });
  }
  if ((kinds.includes('DEADLOCKS') || kinds.includes('CACHE_MISS')) && !failed('CACHE_MISS')) {
    const s = snap.dbStats;
    if (kinds.includes('DEADLOCKS')) {
      const total = toNum(s?.deadlocks);
      out.set('DEADLOCKS', total === null ? { value: null, error: 'pg_stat_database has no row for this database' } : { value: counterDelta(toNum(prev.DEADLOCKS?.total), total), detail: { total } });
    }
    if (kinds.includes('CACHE_MISS')) {
      const hit = toNum(s?.blks_hit);
      const read = toNum(s?.blks_read);
      out.set('CACHE_MISS', hit === null || read === null ? { value: null, error: 'pg_stat_database has no row for this database' } : missRate(read, hit + read, prev.CACHE_MISS));
    }
  }
  if (kinds.includes('DB_SIZE_GROWTH') && !failed('DB_SIZE_GROWTH') && snap.sizeBytes != null) {
    out.set('DB_SIZE_GROWTH', sizeGrowth(snap.sizeBytes, prev.DB_SIZE_GROWTH, snap.now ?? Date.now()));
  }
  if (kinds.includes('PG_WRAPAROUND') && !failed('PG_WRAPAROUND') && snap.wraparound) {
    const age = toNum(snap.wraparound.age) ?? 0;
    out.set('PG_WRAPAROUND', { value: Math.round((age / XID_LIMIT) * 1000) / 10, detail: { age, database: snap.wraparound.datname } });
  }
  if (kinds.includes('REPLICATION_LAG') && !failed('REPLICATION_LAG')) {
    const r = snap.replication;
    if (!r || (r.role === 'primary' && !r.replicas.length)) out.set('REPLICATION_LAG', { value: null, notApplicable: true });
    else if (r.role === 'standby') {
      out.set('REPLICATION_LAG', {
        value: Math.round(r.lag ?? 0),
        floor: r.receiving ? undefined : 'CRITICAL',
        detail: { role: 'standby', ...(r.receiving ? {} : { stopped: 'not receiving from the primary' }) },
      });
    } else {
      const lags = r.replicas.map((x) => x.lag ?? 0);
      const down = r.replicas.filter((x) => x.state !== 'streaming');
      out.set('REPLICATION_LAG', {
        value: Math.round(Math.max(...lags)),
        floor: down.length ? 'WARNING' : undefined,
        detail: { role: 'primary', replicas: r.replicas, ...(down.length ? { stopped: `${down.length} replica(s) not streaming` } : {}) },
      });
    }
  }
  if (kinds.includes('PG_DEAD_TUPLES') && !failed('PG_DEAD_TUPLES') && snap.deadTuples) {
    const tables = snap.deadTuples.map((r) => {
      const live = toNum(r.live) ?? 0;
      const dead = toNum(r.dead) ?? 0;
      return { table: `${r.schema}.${r.table}`, live, dead, percent: pct(dead, live + dead), lastVacuum: r.lastVacuum };
    }).sort((a, b) => b.percent - a.percent);
    out.set('PG_DEAD_TUPLES', { value: tables[0]?.percent ?? 0, detail: { tables: tables.slice(0, 5) } });
  }
  return out;
}

async function tryRead<T>(errors: PgSnapshot['errors'] & object, kind: MonitorKind, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    errors[kind] = errorText(e);
    return null;
  }
}

const ACTIVITY_COLS = `pid, usename, datname, left(query, 200) AS query, wait_event_type AS wait`;

/** Read the PostgreSQL monitors in one short session */
export async function collectPostgres(config: ConnectionConfig, kinds: MonitorKind[], prev: PrevDetails = {}): Promise<Readings> {
  const conn = await ConnectionFactory.createPostgreSQLPool({ ...config, connectionTimeout: CONNECT_TIMEOUT_MS });
  try {
    const client: PoolClient = await conn.pool.connect();
    conn.client = client;
    const want = (k: MonitorKind) => kinds.includes(k);
    const errors: Partial<Record<MonitorKind, string>> = {};
    await client.query(`SET statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    const settings = await client.query(
      "SELECT current_setting('max_connections')::int AS max, current_setting('superuser_reserved_connections')::int AS reserved",
    );
    const sessions = await client.query(
      `SELECT usename, state, count(*)::int AS count FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() GROUP BY usename, state`,
    );
    const active = want('LONG_QUERIES')
      ? (await client.query(
        `SELECT ${ACTIVITY_COLS}, EXTRACT(EPOCH FROM (now() - query_start))::float AS seconds FROM pg_stat_activity
          WHERE state = 'active' AND backend_type = 'client backend' AND pid <> pg_backend_pid() ORDER BY query_start ASC LIMIT 20`,
      )).rows
      : [];
    const lockWaits = want('LOCK_WAITS') ? await tryRead(errors, 'LOCK_WAITS', async () => (await client.query(
      `SELECT ${ACTIVITY_COLS}, EXTRACT(EPOCH FROM (now() - query_start))::float AS seconds, pg_blocking_pids(pid) AS "blockedBy"
         FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND backend_type = 'client backend' AND pid <> pg_backend_pid()
        ORDER BY query_start ASC LIMIT 50`,
    )).rows) : null;
    const idleInTx = want('PG_IDLE_IN_TX') ? await tryRead(errors, 'PG_IDLE_IN_TX', async () => (await client.query(
      `SELECT ${ACTIVITY_COLS}, EXTRACT(EPOCH FROM (now() - state_change))::float AS seconds FROM pg_stat_activity
        WHERE state IN ('idle in transaction', 'idle in transaction (aborted)') AND backend_type = 'client backend'
        ORDER BY state_change ASC LIMIT 20`,
    )).rows) : null;
    const dbStats = want('DEADLOCKS') || want('CACHE_MISS') ? await tryRead(errors, 'CACHE_MISS', async () => (await client.query(
      'SELECT blks_hit, blks_read, deadlocks FROM pg_stat_database WHERE datname = current_database()',
    )).rows[0] ?? null) : null;
    const sizeBytes = want('DB_SIZE_GROWTH') ? await tryRead(errors, 'DB_SIZE_GROWTH', async () =>
      toNum((await client.query('SELECT pg_database_size(current_database()) AS b')).rows[0].b)) : null;
    const wraparound = want('PG_WRAPAROUND') ? await tryRead(errors, 'PG_WRAPAROUND', async () => (await client.query(
      'SELECT datname, age(datfrozenxid)::bigint AS age FROM pg_database WHERE datallowconn ORDER BY age(datfrozenxid) DESC LIMIT 1',
    )).rows[0] ?? null) : null;
    const replication = want('REPLICATION_LAG') ? await tryRead(errors, 'REPLICATION_LAG', async (): Promise<PgSnapshot['replication']> => {
      const standby = (await client.query('SELECT pg_is_in_recovery() AS r')).rows[0].r as boolean;
      if (standby) {
        const r = (await client.query(
          `SELECT CASE WHEN pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() THEN 0
                       ELSE EXTRACT(EPOCH FROM (now() - pg_last_xact_replay_timestamp())) END::float AS lag,
                  EXISTS (SELECT 1 FROM pg_stat_wal_receiver WHERE status = 'streaming') AS receiving`,
        )).rows[0];
        return { role: 'standby', lag: toNum(r.lag), receiving: !!r.receiving };
      }
      const reps = (await client.query(
        `SELECT application_name AS name, client_addr::text AS addr, state, EXTRACT(EPOCH FROM replay_lag)::float AS lag FROM pg_stat_replication`,
      )).rows;
      return { role: 'primary', replicas: reps.map((x) => ({ name: x.name, addr: x.addr, state: x.state, lag: toNum(x.lag) })) };
    }) : null;

    // Per table: when it was last vacuumed, by hand or by autovacuum
    const deadTuples = want('PG_DEAD_TUPLES') ? await tryRead(errors, 'PG_DEAD_TUPLES', async () => (await client.query(
      `SELECT schemaname AS schema, relname AS "table", n_live_tup AS live, n_dead_tup AS dead,
              GREATEST(last_vacuum, last_autovacuum) AS "lastVacuum"
         FROM pg_stat_user_tables WHERE n_live_tup + n_dead_tup >= $1
        ORDER BY n_dead_tup::float / (n_live_tup + n_dead_tup) DESC LIMIT 5`, [DEAD_TUPLES_MIN_ROWS],
    )).rows as PgDeadRow[]) : null;

    const latency = want('LATENCY') ? await roundTrip(() => client.query('SELECT 1')) : null;

    const out = postgresReadings({
      maxConnections: settings.rows[0].max, reserved: settings.rows[0].reserved, sessions: sessions.rows, active,
      lockWaits: lockWaits ?? [], idleInTx: idleInTx ?? [], dbStats, sizeBytes, wraparound, replication, deadTuples, errors, now: Date.now(),
    }, kinds, prev);
    if (latency) out.set('LATENCY', latency);
    return out;
  } finally {
    await ConnectionFactory.closePostgreSQLPool(conn).catch(() => undefined);
  }
}
