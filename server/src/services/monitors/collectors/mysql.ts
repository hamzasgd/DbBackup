import { ConnectionFactory } from '../../engines/connection-factory';
import type { ConnectionConfig } from '../../engines/base.engine';
import type { MonitorKind } from '../registry';
import { counterDelta } from '../evaluate';
import { CONNECT_TIMEOUT_MS, STATEMENT_TIMEOUT_MS, errorText, pct, toNum, type PrevDetails, type Readings } from './types';

/** Thread commands that are never a user's statement */
const IDLE_COMMANDS = new Set(['Sleep', 'Daemon', 'Binlog Dump', 'Binlog Dump GTID', 'Connect', 'Killed']);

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

export interface MySQLSnapshot {
  status: Record<string, string>;
  maxConnections: number;
  ownId: number;
  processes: ProcessRow[];
}

/** Turn what was read from a MySQL/MariaDB server into readings. Pure, for tests. */
export function mysqlReadings(snap: MySQLSnapshot, kinds: MonitorKind[], prev: PrevDetails): Readings {
  const out: Readings = new Map();
  const others = snap.processes.filter((p) => Number(p.ID) !== snap.ownId);

  if (kinds.includes('CONNECTIONS')) {
    const threads = toNum(snap.status.Threads_connected) ?? 0;
    const connected = Math.max(0, threads - 1); // less the collector's own session
    const refusedTotal = toNum(snap.status.Connection_errors_max_connections) ?? 0;
    const prevRefused = toNum(prev.CONNECTIONS?.refusedTotal);
    const refused = counterDelta(prevRefused, refusedTotal);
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
        connected,
        max: snap.maxConnections,
        maxUsed: toNum(snap.status.Max_used_connections),
        refused,
        refusedTotal,
        abortedConnects: toNum(snap.status.Aborted_connects),
        topUsers,
        // Without PROCESS, PROCESSLIST shows only this user's own sessions
        limitedView: visible < connected,
      },
    });
  }

  if (kinds.includes('LONG_QUERIES')) {
    const running = others
      .filter((p) => p.COMMAND && !IDLE_COMMANDS.has(p.COMMAND) && p.INFO)
      .map((p) => ({ id: Number(p.ID), user: p.USER, db: p.DB, seconds: toNum(p.TIME) ?? 0, state: p.STATE, query: (p.INFO ?? '').slice(0, 200) }))
      .sort((a, b) => b.seconds - a.seconds);
    out.set('LONG_QUERIES', {
      value: running[0]?.seconds ?? 0,
      detail: { running: running.length, queries: running.slice(0, 5) },
    });
  }
  return out;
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

    const [statusRows] = await c.query(
      "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Max_used_connections','Connection_errors_max_connections','Aborted_connects')",
    );
    const status: Record<string, string> = {};
    for (const r of statusRows as { Variable_name: string; Value: string }[]) status[r.Variable_name] = r.Value;
    const [vars] = await c.query('SELECT @@max_connections AS maxConnections, CONNECTION_ID() AS ownId');
    const v = (vars as { maxConnections: number; ownId: number }[])[0];

    let processes: ProcessRow[] = [];
    let processError: string | undefined;
    try {
      const [rows] = await c.query(
        'SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE, LEFT(INFO, 200) AS INFO FROM information_schema.PROCESSLIST',
      );
      processes = rows as ProcessRow[];
    } catch (e) {
      processError = errorText(e);
    }

    const out = mysqlReadings({ status, maxConnections: Number(v.maxConnections), ownId: Number(v.ownId), processes }, kinds, prev);
    if (processError && out.has('LONG_QUERIES')) out.set('LONG_QUERIES', { value: null, error: processError });
    return out;
  } finally {
    await ConnectionFactory.closeMySQLConnection(conn).catch(() => undefined);
  }
}
