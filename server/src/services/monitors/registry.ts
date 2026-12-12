import type { DatabaseType } from '@prisma/client';

/**
 * The monitors there are. Each one is read on the heartbeat tick (see monitor.service.ts), from the database itself
 * (`source: 'db'`, one short session per connection, collectors/) or from DbBackup's own tables (`source: 'app'`).
 * Higher values are worse for every kind: a level is reached when the value is at or above its threshold.
 */

export type MonitorKind = 'CONNECTIONS' | 'LONG_QUERIES' | 'LATENCY' | 'ACCESS_CONNECTIONS';
export type Level = 'OK' | 'WARNING' | 'CRITICAL' | 'UNKNOWN' | 'NOT_APPLICABLE';
export type Unit = '%' | 's' | 'ms' | 'count';

export interface MonitorDef {
  kind: MonitorKind;
  label: string;
  description: string;
  unit: Unit;
  engines: DatabaseType[];
  source: 'db' | 'app';
  warnAt: number;
  critAt: number;
  /** On for a connection when its monitors are first set up */
  defaultOn: boolean;
  /** Said when the database refuses to show what this monitor reads */
  privilegeHint?: string;
}

const SQL: DatabaseType[] = ['MYSQL', 'MARIADB', 'POSTGRESQL'];
const MYSQL_LIKE: DatabaseType[] = ['MYSQL', 'MARIADB'];

export const MONITORS: Record<MonitorKind, MonitorDef> = {
  CONNECTIONS: {
    kind: 'CONNECTIONS',
    label: 'Connections in use',
    description: 'Open connections as a share of the most the server allows (max_connections / maxclients). '
      + 'When it is full, new connections are refused.',
    unit: '%',
    engines: [...SQL, 'REDIS'],
    source: 'db',
    warnAt: 80,
    critAt: 95,
    defaultOn: true,
    privilegeHint: 'To see who holds the connections, the database user needs PROCESS (MySQL/MariaDB)',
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
  LATENCY: {
    kind: 'LATENCY',
    label: 'Response time',
    description: 'How long the heartbeat takes to get an answer, averaged over its last three checks.',
    unit: 'ms',
    engines: [...SQL, 'MONGODB', 'REDIS'],
    source: 'app',
    warnAt: 500,
    critAt: 2000,
    defaultOn: true,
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
};

export const MONITOR_KINDS = Object.keys(MONITORS) as MonitorKind[];

export function isMonitorKind(v: string): v is MonitorKind {
  return Object.prototype.hasOwnProperty.call(MONITORS, v);
}

/** The kinds that fit a connection's engine */
export function kindsFor(type: DatabaseType): MonitorKind[] {
  return MONITOR_KINDS.filter((k) => MONITORS[k].engines.includes(type));
}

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
    case 'ACCESS_CONNECTIONS': {
      const top = Array.isArray(d.accesses) ? (d.accesses[0] as { name?: string; open?: number; max?: number } | undefined) : undefined;
      return top?.name !== undefined ? `"${top.name}" uses ${top.open} of ${top.max} connections (${Math.round(value)}%)` : `${Math.round(value)}%`;
    }
  }
}
