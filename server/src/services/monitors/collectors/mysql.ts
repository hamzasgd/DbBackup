import { ConnectionFactory } from '../../engines/connection-factory';
import type { ConnectionConfig } from '../../engines/base.engine';
import type { MonitorKind } from '../registry';
import { counterDelta } from '../evaluate';
import {
  CONNECT_TIMEOUT_MS, STATEMENT_TIMEOUT_MS, errorText, missRate, pct, roundTrip, sizeGrowth, toNum,
  type PrevDetails, type Reading, type Readings,
} from './types';

/** Thread commands that are never a user's statement */
const IDLE_COMMANDS = new Set(['Sleep', 'Daemon', 'Binlog Dump', 'Binlog Dump GTID', 'Connect', 'Killed']);
/** PROCESSLIST states of a statement queued behind a table or metadata lock (row lock waits are counted by InnoDB) */
const LOCK_STATE = /^Waiting for .*lock/i;

const STATUS_VARS = [
  'Threads_connected', 'Max_used_connections', 'Connection_errors_max_connections', 'Aborted_connects',
  'Innodb_row_lock_current_waits', 'Innodb_deadlocks', 'Slow_queries', 'Innodb_buffer_pool_reads',
  'Innodb_buffer_pool_read_requests', 'Open_files',
];

export interface ProcessRow {
  ID: number | string;
  USER: string | null;
  HOST: string | null;
  DB: string | null;
  COMMAND: string | null;
  TIME: number | string | null;
  STATE: string | null;
  INFO: string | null;
}

/** SHOW REPLICA STATUS (or SHOW SLAVE STATUS) row, with either spelling of the column names */
export type ReplicaRow = Record<string, string | number | null>;

export interface MySQLSnapshot {
  status: Record<string, string>;
  maxConnections: number;
  ownId: number;
  processes: ProcessRow[];
  openFilesLimit?: number;
  longQueryTime?: number;
  /** Deadlocks so far, where the server counts them (MariaDB status, MySQL INNODB_METRICS) */
  deadlocksTotal?: number | null;
  sizeBytes?: number | null;
  /** null: not a replica */
  replica?: ReplicaRow | null;
  /** Per kind: the extra read for it failed */
  errors?: Partial<Record<MonitorKind, string>>;
  now?: number;
}

const queryRows = (rows: ProcessRow[], ownId: number) =>
  rows.filter((p) => Number(p.ID) !== ownId)
    .map((p) => ({ id: Number(p.ID), user: p.USER, db: p.DB, seconds: toNum(p.TIME) ?? 0, state: p.STATE, query: (p.INFO ?? '').slice(0, 200) }))
    .sort((a, b) => b.seconds - a.seconds);

function replicaReading(r: ReplicaRow): Reading {
  const pick = (...names: string[]) => { for (const n of names) if (n in r) return r[n]; return null; };
  const io = String(pick('Replica_IO_Running', 'Slave_IO_Running') ?? '');
  const sql = String(pick('Replica_SQL_Running', 'Slave_SQL_Running') ?? '');
  const lag = toNum(pick('Seconds_Behind_Source', 'Seconds_Behind_Master'));
  const lastError = String(pick('Last_IO_Error') || pick('Last_SQL_Error') || '').slice(0, 300) || undefined;
  const source = `${pick('Source_Host', 'Master_Host') ?? '?'}:${pick('Source_Port', 'Master_Port') ?? '?'}`;
  const stopped = io !== 'Yes' || sql !== 'Yes'
    ? [io !== 'Yes' ? `IO thread ${io || 'not running'}` : '', sql !== 'Yes' ? `SQL thread ${sql || 'not running'}` : ''].filter(Boolean).join(', ')
    : undefined;
  return {
    value: lag ?? 0,
    floor: stopped ? 'CRITICAL' : undefined,
    detail: { role: 'replica', source, ioRunning: io, sqlRunning: sql, ...(stopped ? { stopped } : {}), ...(lastError ? { lastError } : {}) },
  };
}

/** Turn what was read from a MySQL/MariaDB server into readings. Pure, for tests. */
export function mysqlReadings(snap: MySQLSnapshot, kinds: MonitorKind[], prev: PrevDetails): Readings {
  const out: Readings = new Map();
  const st = snap.status;
  const others = snap.processes.filter((p) => Number(p.ID) !== snap.ownId);
  const failed = (k: MonitorKind) => {
    const e = snap.errors?.[k];
    if (e) out.set(k, { value: null, error: e });
    return !!e;
  };

  if (kinds.includes('CONNECTIONS')) {
    const threads = toNum(st.Threads_connected) ?? 0;
    const connected = Math.max(0, threads - 1); // less the collector's own session
    const refusedTotal = toNum(st.Connection_errors_max_connections) ?? 0;
    const refused = counterDelta(toNum(prev.CONNECTIONS?.refusedTotal), refusedTotal);
    const users = new Map<string, number>();
    for (const p of others) {
      if (p.COMMAND === 'Daemon' || !p.USER || p.USER === 'system user' || p.USER === 'event_scheduler') continue;
      users.set(p.USER, (users.get(p.USER) ?? 0) + 1);
    }
    const topUsers = [...users.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([user, count]) => ({ user, count }));
    const visible = [...users.values()].reduce((a, b) => a + b, 0);
    out.set('CONNECTIONS', {
      value: pct(connected, snap.maxConnections),
      floor: refused > 0 ? 'WARNING' : undefined,
      detail: {
        connected, max: snap.maxConnections, maxUsed: toNum(st.Max_used_connections), refused, refusedTotal,
        abortedConnects: toNum(st.Aborted_connects), topUsers,
        // Without PROCESS, PROCESSLIST shows only this user's own sessions
        limitedView: visible < connected,
      },
    });
  }

  if (kinds.includes('LONG_QUERIES') && !failed('LONG_QUERIES')) {
    const running = queryRows(others.filter((p) => p.COMMAND && !IDLE_COMMANDS.has(p.COMMAND) && p.INFO), snap.ownId);
    out.set('LONG_QUERIES', { value: running[0]?.seconds ?? 0, detail: { running: running.length, queries: running.slice(0, 5) } });
  }

  if (kinds.includes('LOCK_WAITS')) {
    const rowWaits = toNum(st.Innodb_row_lock_current_waits) ?? 0;
    const lockQueued = queryRows(others.filter((p) => p.STATE && LOCK_STATE.test(p.STATE)), snap.ownId);
    out.set('LOCK_WAITS', {
      value: rowWaits + lockQueued.length,
      detail: { rowLockWaits: rowWaits, tableLockWaits: lockQueued.length, queries: lockQueued.slice(0, 5) },
    });
  }

  if (kinds.includes('DEADLOCKS') && !failed('DEADLOCKS')) {
    const total = snap.deadlocksTotal ?? null;
    out.set('DEADLOCKS', total === null
      ? { value: null, error: 'This server does not count deadlocks (InnoDB metric lock_deadlocks is off)' }
      : { value: counterDelta(toNum(prev.DEADLOCKS?.total), total), detail: { total } });
  }

  if (kinds.includes('SLOW_QUERIES')) {
    const total = toNum(st.Slow_queries) ?? 0;
    out.set('SLOW_QUERIES', { value: counterDelta(toNum(prev.SLOW_QUERIES?.total), total), detail: { total, longQueryTime: snap.longQueryTime } });
  }

  if (kinds.includes('CACHE_MISS')) {
    const reads = toNum(st.Innodb_buffer_pool_reads);
    const requests = toNum(st.Innodb_buffer_pool_read_requests);
    out.set('CACHE_MISS', reads === null || requests === null
      ? { value: null, error: 'The server did not report InnoDB buffer pool reads' }
      : missRate(reads, requests, prev.CACHE_MISS));
  }

  if (kinds.includes('OPEN_FILES')) {
    const open = toNum(st.Open_files) ?? 0;
    const max = snap.openFilesLimit ?? 0;
    out.set('OPEN_FILES', max > 0 ? { value: pct(open, max), detail: { open, max } } : { value: null, error: 'open_files_limit is not set' });
  }

  if (kinds.includes('DB_SIZE_GROWTH') && !failed('DB_SIZE_GROWTH') && snap.sizeBytes != null) {
    out.set('DB_SIZE_GROWTH', sizeGrowth(snap.sizeBytes, prev.DB_SIZE_GROWTH, snap.now ?? Date.now()));
  }

  if (kinds.includes('REPLICATION_LAG') && !failed('REPLICATION_LAG')) {
    out.set('REPLICATION_LAG', snap.replica ? replicaReading(snap.replica) : { value: null, notApplicable: true });
  }
  return out;
}

type Conn = Awaited<ReturnType<typeof ConnectionFactory.createMySQLConnection>>['connection'];

/** MySQL's "You have an error in your SQL syntax" */
const ER_PARSE_ERROR = 1064;

/**
 * The replica status row, or null on a server that is not a replica. SHOW REPLICA STATUS is MySQL 8.0.22+ and
 * MariaDB 10.5.1+; the older SHOW SLAVE STATUS is tried only when the server does not know the new words, since
 * MySQL 8.4 removed it and its syntax error would hide the real reason (most often a missing REPLICATION CLIENT).
 */
export async function replicaStatus(run: (sql: string) => Promise<ReplicaRow[]>): Promise<ReplicaRow | null> {
  try {
    return (await run('SHOW REPLICA STATUS'))[0] ?? null;
  } catch (e) {
    if ((e as { errno?: number }).errno !== ER_PARSE_ERROR) throw e;
    return (await run('SHOW SLAVE STATUS'))[0] ?? null;
  }
}

async function rows<T>(c: Conn, sql: string, params: unknown[] = []): Promise<T[]> {
  const [r] = await c.query(sql, params);
  return r as T[];
}

/** Read the MySQL/MariaDB monitors in one short session */
export async function collectMySQL(config: ConnectionConfig, kinds: MonitorKind[], prev: PrevDetails): Promise<Readings> {
  const conn = await ConnectionFactory.createMySQLConnection(
    { ...config, connectionTimeout: CONNECT_TIMEOUT_MS },
    { connectTimeout: CONNECT_TIMEOUT_MS },
  );
  try {
    const c = conn.connection;
    // A read cut short is better than a monitor stuck on a busy server; MySQL and MariaDB spell it differently
    await c.query(`SET SESSION max_execution_time=${STATEMENT_TIMEOUT_MS}`).catch(() =>
      c.query(`SET SESSION max_statement_time=${STATEMENT_TIMEOUT_MS / 1000}`).catch(() => undefined));

    const status: Record<string, string> = {};
    for (const r of await rows<{ Variable_name: string; Value: string }>(c, `SHOW GLOBAL STATUS WHERE Variable_name IN (${STATUS_VARS.map(() => '?').join(',')})`, STATUS_VARS)) {
      status[r.Variable_name] = r.Value;
    }
    const v = (await rows<{ maxConnections: number; ownId: number; openFilesLimit: number; longQueryTime: number }>(
      c, 'SELECT @@max_connections AS maxConnections, CONNECTION_ID() AS ownId, @@open_files_limit AS openFilesLimit, @@long_query_time AS longQueryTime',
    ))[0];

    const errors: Partial<Record<MonitorKind, string>> = {};
    const want = (k: MonitorKind) => kinds.includes(k);

    let processes: ProcessRow[] = [];
    if (want('CONNECTIONS') || want('LONG_QUERIES') || want('LOCK_WAITS')) {
      try {
        processes = await rows<ProcessRow>(c, 'SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE, LEFT(INFO, 200) AS INFO FROM information_schema.PROCESSLIST');
      } catch (e) {
        errors.LONG_QUERIES = errorText(e);
      }
    }

    let deadlocksTotal: number | null = null;
    if (want('DEADLOCKS')) {
      deadlocksTotal = toNum(status.Innodb_deadlocks); // MariaDB
      if (deadlocksTotal === null) {
        try {
          const m = await rows<{ COUNT: number | string; STATUS: string }>(c, "SELECT COUNT, STATUS FROM information_schema.INNODB_METRICS WHERE NAME = 'lock_deadlocks'");
          if (m[0] && String(m[0].STATUS).toLowerCase() === 'enabled') deadlocksTotal = toNum(m[0].COUNT);
        } catch (e) {
          errors.DEADLOCKS = errorText(e);
        }
      }
    }

    let sizeBytes: number | null = null;
    if (want('DB_SIZE_GROWTH')) {
      try {
        const r = config.database
          ? await rows<{ b: string | number | null }>(c, 'SELECT SUM(DATA_LENGTH + INDEX_LENGTH) AS b FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', [config.database])
          : await rows<{ b: string | number | null }>(c, "SELECT SUM(DATA_LENGTH + INDEX_LENGTH) AS b FROM information_schema.TABLES WHERE TABLE_SCHEMA NOT IN ('mysql','sys','performance_schema','information_schema')");
        sizeBytes = toNum(r[0]?.b) ?? 0;
      } catch (e) {
        errors.DB_SIZE_GROWTH = errorText(e);
      }
    }

    let replica: ReplicaRow | null = null;
    if (want('REPLICATION_LAG')) {
      try {
        replica = await replicaStatus((sql) => rows<ReplicaRow>(c, sql));
      } catch (e) {
        errors.REPLICATION_LAG = errorText(e);
      }
    }

    const latency = want('LATENCY') ? await roundTrip(() => c.query('SELECT 1')) : null;

    const out = mysqlReadings({
      status, maxConnections: Number(v.maxConnections), ownId: Number(v.ownId), processes,
      openFilesLimit: Number(v.openFilesLimit), longQueryTime: Number(v.longQueryTime),
      deadlocksTotal, sizeBytes, replica, errors, now: Date.now(),
    }, kinds, prev);
    if (latency) out.set('LATENCY', latency);
    return out;
  } finally {
    await ConnectionFactory.closeMySQLConnection(conn).catch(() => undefined);
  }
}
