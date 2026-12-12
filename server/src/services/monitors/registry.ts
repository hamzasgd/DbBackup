import type { DatabaseType } from '@prisma/client';

/**
 * The monitors there are. Each one is read on the heartbeat tick (see monitor.service.ts), from the database itself
 * (`source: 'db'`, one short session per connection, collectors/) or from DbBackup's own tables (`source: 'app'`).
 * Most kinds are worse when higher: a level is reached at or above its threshold. A `direction: 'lower'` kind is the
 * other way round (days until something runs out). `source: 'event'` kinds are not read on the tick but when their
 * event happens (a backup completes).
 */

export type MonitorKind =
  | 'CONNECTIONS' | 'LONG_QUERIES' | 'LOCK_WAITS' | 'DEADLOCKS' | 'SLOW_QUERIES' | 'PG_IDLE_IN_TX' | 'LATENCY'
  | 'CACHE_MISS' | 'REPLICATION_LAG' | 'DB_SIZE_GROWTH' | 'OPEN_FILES' | 'PG_WRAPAROUND' | 'REDIS_MEMORY'
  | 'ACCESS_CONNECTIONS' | 'GATEWAY_FAILED_LOGINS' | 'GATEWAY_BLOCKED' | 'MCP_ACTIVITY' | 'ACCESS_EXPIRY'
  | 'BACKUP_SIZE_CHANGE' | 'PG_DEAD_TUPLES' | 'MONGO_CACHE' | 'BACKUP_DURATION';
export type Level = 'OK' | 'WARNING' | 'CRITICAL' | 'UNKNOWN' | 'NOT_APPLICABLE';
export type Unit = '%' | 's' | 'ms' | 'count' | 'days';

export interface MonitorDef {
  kind: MonitorKind;
  label: string;
  description: string;
  unit: Unit;
  engines: DatabaseType[];
  source: 'db' | 'app' | 'event';
  /** 'lower': a level is reached at or below its threshold */
  direction?: 'higher' | 'lower';
  /** Rated on each reading as it is, without waiting for calm checks (one reading per event) */
  immediate?: boolean;
  warnAt: number;
  critAt: number;
  /** On for a connection when its monitors are first set up */
  defaultOn: boolean;
  /** Said when the database refuses to show what this monitor reads */
  privilegeHint?: string;
}

const SQL: DatabaseType[] = ['MYSQL', 'MARIADB', 'POSTGRESQL'];
const MYSQL_LIKE: DatabaseType[] = ['MYSQL', 'MARIADB'];
const PG: DatabaseType[] = ['POSTGRESQL'];
/** Engines DbBackup takes backups of */
const BACKED_UP: DatabaseType[] = [...SQL, 'MONGODB', 'REDIS'];

export const MONITORS: Record<MonitorKind, MonitorDef> = {
  CONNECTIONS: {
    kind: 'CONNECTIONS',
    label: 'Connections in use',
    description: 'Open connections as a share of the most the server allows (max_connections / maxclients; on '
      + 'MongoDB, open plus still available). When it is full, new connections are refused.',
    unit: '%',
    engines: [...SQL, 'REDIS', 'MONGODB'],
    source: 'db',
    warnAt: 80,
    critAt: 95,
    defaultOn: true,
    privilegeHint: 'To see who holds the connections, the database user needs PROCESS (MySQL/MariaDB); '
      + 'on MongoDB, reading the server status needs the clusterMonitor role',
  },
  LONG_QUERIES: {
    kind: 'LONG_QUERIES',
    label: 'Long-running queries',
    description: 'How long the longest statement has been running, in seconds. A stuck query holds locks and slows '
      + 'everything after it.',
    unit: 's',
    engines: SQL,
    source: 'db',
    warnAt: 60,
    critAt: 300,
    defaultOn: true,
    privilegeHint: 'To see other users\' queries, the database user needs PROCESS (MySQL/MariaDB) or pg_read_all_stats (PostgreSQL)',
  },
  LOCK_WAITS: {
    kind: 'LOCK_WAITS',
    label: 'Lock waits',
    description: 'Statements waiting right now for a lock another session holds (row locks, and on MySQL/MariaDB also '
      + 'table and metadata locks, such as everything queued behind an ALTER TABLE).',
    unit: 'count',
    engines: SQL,
    source: 'db',
    warnAt: 5,
    critAt: 20,
    defaultOn: true,
  },
  DEADLOCKS: {
    kind: 'DEADLOCKS',
    label: 'Deadlocks',
    description: 'Deadlocks since the last check: two transactions each waiting for the other, one of them rolled back.',
    unit: 'count',
    engines: SQL,
    source: 'db',
    warnAt: 3,
    critAt: 10,
    defaultOn: true,
  },
  SLOW_QUERIES: {
    kind: 'SLOW_QUERIES',
    label: 'Slow queries',
    description: 'Statements since the last check that took longer than the server\'s long_query_time (counted even '
      + 'with the slow query log off). A jump often follows a release that lost an index.',
    unit: 'count',
    engines: MYSQL_LIKE,
    source: 'db',
    warnAt: 20,
    critAt: 100,
    defaultOn: true,
  },
  PG_IDLE_IN_TX: {
    kind: 'PG_IDLE_IN_TX',
    label: 'Idle in transaction',
    description: 'How long the oldest session has sat in an open transaction doing nothing, in seconds. It holds '
      + 'its locks and stops VACUUM from cleaning up.',
    unit: 's',
    engines: PG,
    source: 'db',
    warnAt: 60,
    critAt: 600,
    defaultOn: true,
    privilegeHint: 'To see other users\' sessions, the database user needs pg_read_all_stats',
  },
  LATENCY: {
    kind: 'LATENCY',
    label: 'Response time',
    description: 'How long the database takes to answer a trivial query (SELECT 1, or a ping), in ms: the middle of '
      + 'three tries on an open connection, so connecting, logging in and any SSH tunnel are not counted. On Redis it '
      + 'includes starting redis-cli.',
    unit: 'ms',
    engines: [...SQL, 'MONGODB', 'REDIS'],
    source: 'db',
    warnAt: 500,
    critAt: 2000,
    defaultOn: true,
  },
  CACHE_MISS: {
    kind: 'CACHE_MISS',
    label: 'Reads from disk',
    description: 'Share of reads since the last check that missed the memory cache (InnoDB buffer pool / shared '
      + 'buffers) and went to disk. High means the database needs more memory.',
    unit: '%',
    engines: SQL,
    source: 'db',
    warnAt: 5,
    critAt: 20,
    defaultOn: true,
  },
  REPLICATION_LAG: {
    kind: 'REPLICATION_LAG',
    label: 'Replication lag',
    description: 'How far behind a replica is, in seconds; a replica whose replication has stopped is critical. '
      + 'Not used on a server without replicas.',
    unit: 's',
    engines: SQL,
    source: 'db',
    warnAt: 30,
    critAt: 300,
    defaultOn: true,
    privilegeHint: 'To read replication status, the database user needs REPLICATION CLIENT (MySQL/MariaDB) or pg_monitor (PostgreSQL)',
  },
  DB_SIZE_GROWTH: {
    kind: 'DB_SIZE_GROWTH',
    label: 'Database growth',
    description: 'How much the database grew in the last 24 hours, in %. With the disk size set, also how many days '
      + 'until it is full (under 30 days: warning, under 7: critical). Counts tables and indexes, not logs.',
    unit: '%',
    engines: SQL,
    source: 'db',
    warnAt: 25,
    critAt: 100,
    defaultOn: true,
  },
  OPEN_FILES: {
    kind: 'OPEN_FILES',
    label: 'Open files',
    description: 'Files the server has open as a share of open_files_limit. At the limit, tables cannot be opened.',
    unit: '%',
    engines: MYSQL_LIKE,
    source: 'db',
    warnAt: 80,
    critAt: 95,
    defaultOn: true,
  },
  PG_WRAPAROUND: {
    kind: 'PG_WRAPAROUND',
    label: 'Transaction ID age',
    description: 'Age of the oldest unfrozen transaction ID as a share of the 2.1 billion PostgreSQL can count. '
      + 'Near 100%, PostgreSQL stops taking writes until a VACUUM catches up.',
    unit: '%',
    engines: PG,
    source: 'db',
    warnAt: 50,
    critAt: 75,
    defaultOn: true,
  },
  PG_DEAD_TUPLES: {
    kind: 'PG_DEAD_TUPLES',
    label: 'Dead rows',
    description: 'The share of dead rows (left by UPDATE and DELETE, not yet vacuumed) in the worst table of this '
      + 'database with at least 10,000 rows. A high share means autovacuum is falling behind: the table grows and '
      + 'reads slow down.',
    unit: '%',
    engines: PG,
    source: 'db',
    warnAt: 20,
    critAt: 50,
    defaultOn: true,
  },
  REDIS_MEMORY: {
    kind: 'REDIS_MEMORY',
    label: 'Memory used',
    description: 'Memory Redis uses as a share of maxmemory; any key evicted since the last check is a warning. '
      + 'Not used when maxmemory is not set.',
    unit: '%',
    engines: ['REDIS'],
    source: 'db',
    warnAt: 80,
    critAt: 95,
    defaultOn: true,
  },
  MONGO_CACHE: {
    kind: 'MONGO_CACHE',
    label: 'Cache in use',
    description: 'Data in the WiredTiger cache as a share of its size. Past about 95%, queries have to wait while '
      + 'MongoDB makes room; changed data not yet written (dirty) above 20% of the cache is a warning too.',
    unit: '%',
    engines: ['MONGODB'],
    source: 'db',
    warnAt: 90,
    critAt: 95,
    defaultOn: true,
    privilegeHint: 'Reading the server status needs the clusterMonitor role',
  },
  ACCESS_CONNECTIONS: {
    kind: 'ACCESS_CONNECTIONS',
    label: 'Database accesses at their limit',
    description: 'For the people given access to this database (Database access page): the open sessions of the '
      + 'busiest access as a share of its connection limit. At 100%, its next login is refused.',
    unit: '%',
    engines: MYSQL_LIKE,
    source: 'app',
    warnAt: 80,
    critAt: 100,
    defaultOn: true,
  },
  GATEWAY_FAILED_LOGINS: {
    kind: 'GATEWAY_FAILED_LOGINS',
    label: 'Failed logins at the gateway',
    description: 'Logins to this database\'s accesses refused at the gateway in the last 15 minutes: wrong '
      + 'passwords, accesses that are off or expired, and addresses shut out after too many tries.',
    unit: 'count',
    engines: MYSQL_LIKE,
    source: 'app',
    warnAt: 10,
    critAt: 50,
    defaultOn: true,
  },
  GATEWAY_BLOCKED: {
    kind: 'GATEWAY_BLOCKED',
    label: 'Refused statements',
    description: 'Statements the gateway refused since the last check because the access does not allow them '
      + '(a write on a read-only access, a table it does not cover).',
    unit: 'count',
    engines: MYSQL_LIKE,
    source: 'app',
    warnAt: 5,
    critAt: 50,
    defaultOn: true,
  },
  MCP_ACTIVITY: {
    kind: 'MCP_ACTIVITY',
    label: 'AI (MCP) activity',
    description: 'Calls through the accesses\' AI (MCP) endpoints in the last hour. More than half of them failing '
      + '(with at least 10 calls) is a warning too.',
    unit: 'count',
    engines: MYSQL_LIKE,
    source: 'app',
    warnAt: 500,
    critAt: 2000,
    defaultOn: true,
  },
  ACCESS_EXPIRY: {
    kind: 'ACCESS_EXPIRY',
    label: 'Accesses about to expire',
    description: 'Days until the first access that is on expires, so no one is locked out by surprise. Not used '
      + 'when no access has an end date.',
    unit: 'days',
    engines: MYSQL_LIKE,
    source: 'app',
    direction: 'lower',
    warnAt: 3,
    critAt: 1,
    defaultOn: true,
  },
  BACKUP_SIZE_CHANGE: {
    kind: 'BACKUP_SIZE_CHANGE',
    label: 'Backup size change',
    description: 'Checked when a backup completes: how much smaller it is than the connection\'s last completed '
      + 'backup in the same format, in %. Much smaller often means missing data; twice the size or more is a warning too.',
    unit: '%',
    engines: BACKED_UP,
    source: 'event',
    immediate: true,
    warnAt: 25,
    critAt: 50,
    defaultOn: true,
  },
  BACKUP_DURATION: {
    kind: 'BACKUP_DURATION',
    label: 'Backup duration',
    description: 'Checked when a backup completes: how much longer it took than usual (the middle of the last 5 '
      + 'backups in the same format), in %. Rated once there are 3 earlier backups; a backup that took less than '
      + '2 minutes longer than usual is always OK.',
    unit: '%',
    engines: BACKED_UP,
    source: 'event',
    immediate: true,
    warnAt: 100,
    critAt: 300,
    defaultOn: true,
  },
};

export const MONITOR_KINDS = Object.keys(MONITORS) as MonitorKind[];

export function isMonitorKind(v: string): v is MonitorKind {
  return Object.prototype.hasOwnProperty.call(MONITORS, v);
}

/** The kinds that fit a connection's engine */
export function kindsFor(type: DatabaseType): MonitorKind[] {
  return MONITOR_KINDS.filter((k) => MONITORS[k].engines.includes(type));
}

const round1 = (v: number): number => Math.round(v * 10) / 10;
const mb = (b: number): string => (b >= 1024 ** 3 ? `${round1(b / 1024 ** 3)} GB`
  : b >= 1024 ** 2 ? `${round1(b / 1024 ** 2)} MB` : b >= 1024 ? `${round1(b / 1024)} KB` : `${b} B`);
const duration = (s: number): string => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`
  : s >= 60 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${Math.round(s)} s`);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The value in words, for alerts: "142 of 151 connections (94%)" */
export function describeValue(kind: MonitorKind, value: number | null, detail?: Record<string, unknown> | null): string {
  if (value === null) return 'no reading';
  const d = detail ?? {};
  switch (kind) {
    case 'CONNECTIONS': {
      const used = num(d.connected);
      const max = num(d.max);
      return used !== null && max !== null ? `${used} of ${max} connections (${Math.round(value)}%)` : `${Math.round(value)}%`;
    }
    case 'LONG_QUERIES':
      return value > 0 ? `longest statement running ${Math.round(value)} s` : 'no statement running';
    case 'LATENCY':
      return `${Math.round(value)} ms`;
    case 'LOCK_WAITS':
      return `${value} statement${value === 1 ? '' : 's'} waiting for a lock`;
    case 'DEADLOCKS':
      return `${value} deadlock${value === 1 ? '' : 's'} since the last check`;
    case 'SLOW_QUERIES':
      return `${value} slow quer${value === 1 ? 'y' : 'ies'} since the last check`;
    case 'PG_IDLE_IN_TX':
      return value > 0 ? `a transaction idle for ${Math.round(value)} s` : 'no idle transaction';
    case 'CACHE_MISS':
      return `${round1(value)}% of reads from disk`;
    case 'REPLICATION_LAG':
      return d.stopped ? `replication stopped (${String(d.stopped)})` : `${Math.round(value)} s behind`;
    case 'DB_SIZE_GROWTH': {
      const days = num(d.daysLeft);
      return `grew ${round1(value)}% in 24 h${days !== null ? `, full in about ${Math.max(0, Math.round(days))} days` : ''}`;
    }
    case 'OPEN_FILES':
      return `${num(d.open) ?? '?'} of ${num(d.max) ?? '?'} files open (${Math.round(value)}%)`;
    case 'PG_WRAPAROUND':
      return `oldest transaction ID at ${round1(value)}% of the limit${d.database ? ` (${String(d.database)})` : ''}`;
    case 'PG_DEAD_TUPLES': {
      const top = Array.isArray(d.tables) ? (d.tables[0] as { table?: string } | undefined) : undefined;
      return `${round1(value)}% dead rows${top?.table ? ` in ${top.table}` : ''}`;
    }
    case 'MONGO_CACHE': {
      const dirty = num(d.dirtyPercent);
      return `cache ${Math.round(value)}% full${dirty !== null && dirty >= 1 ? `, ${Math.round(dirty)}% not yet written` : ''}`;
    }
    case 'BACKUP_DURATION': {
      const took = num(d.seconds);
      const usual = num(d.usualSeconds);
      const times = took !== null && usual !== null ? ` (${duration(took)}, usually ${duration(usual)})` : '';
      return value >= 0 ? `backup took ${Math.round(value)}% longer than usual${times}` : `backup ${Math.round(-value)}% faster than usual${times}`;
    }
    case 'REDIS_MEMORY':
      return `${Math.round(value)}% of maxmemory${num(d.evicted) ? `, ${num(d.evicted)} keys evicted` : ''}`;
    case 'GATEWAY_FAILED_LOGINS':
      return `${value} failed login${value === 1 ? '' : 's'} in 15 minutes`;
    case 'GATEWAY_BLOCKED':
      return `${value} statement${value === 1 ? '' : 's'} refused since the last check`;
    case 'MCP_ACTIVITY': {
      const failed = num(d.failed);
      return `${value} AI call${value === 1 ? '' : 's'} in the last hour${failed ? `, ${failed} failed` : ''}`;
    }
    case 'ACCESS_EXPIRY': {
      const first = Array.isArray(d.accesses) ? (d.accesses[0] as { name?: string } | undefined) : undefined;
      const days = round1(value);
      return `${first?.name ? `"${first.name}"` : 'an access'} expires in ${days} day${days === 1 ? '' : 's'}`;
    }
    case 'BACKUP_SIZE_CHANGE': {
      const was = num(d.previousBytes);
      const now = num(d.sizeBytes);
      const sizes = was !== null && now !== null ? ` (${mb(was)} → ${mb(now)})` : '';
      return value >= 0 ? `backup ${round1(value)}% smaller than the last one${sizes}` : `backup ${round1(-value)}% larger than the last one${sizes}`;
    }
    case 'ACCESS_CONNECTIONS': {
      const top = Array.isArray(d.accesses) ? (d.accesses[0] as { name?: string; open?: number; max?: number } | undefined) : undefined;
      return top?.name !== undefined ? `"${top.name}" uses ${top.open} of ${top.max} connections (${Math.round(value)}%)` : `${Math.round(value)}%`;
    }
  }
}
