import { ConnectionFactory } from '../../engines/connection-factory';
import type { ConnectionConfig } from '../../engines/base.engine';
import type { MonitorKind } from '../registry';
import { CONNECT_TIMEOUT_MS, STATEMENT_TIMEOUT_MS, pct, toNum, type Readings } from './types';

export interface PgSessionRow { usename: string | null; state: string | null; count: number | string }
export interface PgActiveRow { pid: number; usename: string | null; datname: string | null; seconds: number | string; query: string | null; wait: string | null }

export interface PgSnapshot {
  maxConnections: number;
  reserved: number;
  sessions: PgSessionRow[];
  active: PgActiveRow[];
}

/** Turn what was read from a PostgreSQL server into readings. Pure, for tests. */
export function postgresReadings(snap: PgSnapshot, kinds: MonitorKind[]): Readings {
  const out: Readings = new Map();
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
        connected,
        max,
        maxConnections: snap.maxConnections,
        reserved: snap.reserved,
        states,
        topUsers: [...users.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([user, count]) => ({ user, count })),
      },
    });
  }
  if (kinds.includes('LONG_QUERIES')) {
    const queries = snap.active
      .map((r) => ({ id: r.pid, user: r.usename, db: r.datname, seconds: Math.round(toNum(r.seconds) ?? 0), state: r.wait, query: (r.query ?? '').slice(0, 200) }))
      .sort((a, b) => b.seconds - a.seconds);
    out.set('LONG_QUERIES', {
      value: queries[0]?.seconds ?? 0,
      detail: {
        running: queries.length,
        queries: queries.slice(0, 5),
        // Other users' query text needs pg_read_all_stats
        limitedView: queries.some((q) => q.query === '<insufficient privilege>'),
      },
    });
  }
  return out;
}

/** Read the PostgreSQL monitors in one short session */
export async function collectPostgres(config: ConnectionConfig, kinds: MonitorKind[]): Promise<Readings> {
  const conn = await ConnectionFactory.createPostgreSQLPool({ ...config, connectionTimeout: CONNECT_TIMEOUT_MS });
  try {
    const client = await conn.pool.connect();
    conn.client = client;
    await client.query(`SET statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    const settings = await client.query(
      "SELECT current_setting('max_connections')::int AS max, current_setting('superuser_reserved_connections')::int AS reserved",
    );
    const sessions = await client.query(
      `SELECT usename, state, count(*)::int AS count FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() GROUP BY usename, state`,
    );
    const active = kinds.includes('LONG_QUERIES')
      ? (await client.query(
        `SELECT pid, usename, datname, EXTRACT(EPOCH FROM (now() - query_start))::float AS seconds,
                left(query, 200) AS query, wait_event_type AS wait
           FROM pg_stat_activity
          WHERE state = 'active' AND backend_type = 'client backend' AND pid <> pg_backend_pid()
          ORDER BY query_start ASC LIMIT 20`,
      )).rows
      : [];
    return postgresReadings({
      maxConnections: settings.rows[0].max,
      reserved: settings.rows[0].reserved,
      sessions: sessions.rows,
      active,
    }, kinds);
  } finally {
    await ConnectionFactory.closePostgreSQLPool(conn).catch(() => undefined);
  }
}
