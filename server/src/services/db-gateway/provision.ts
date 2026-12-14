import crypto from 'crypto';
import type mysql2 from 'mysql2/promise';
import { ConnectionFactory } from '../engines/connection-factory';
import type { ConnectionConfig } from '../engines/base.engine';
import { randomPassword } from './protocol';

/** Rights that can be given on a whole database */
export const DATABASE_PRIVILEGES = [
  'SELECT', 'SHOW VIEW', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'INDEX', 'REFERENCES',
  'CREATE VIEW', 'TRIGGER', 'CREATE TEMPORARY TABLES', 'LOCK TABLES', 'EXECUTE', 'CREATE ROUTINE',
  'ALTER ROUTINE', 'EVENT',
] as const;

/** Rights that can be given on single tables */
export const TABLE_PRIVILEGES = [
  'SELECT', 'SHOW VIEW', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'INDEX', 'REFERENCES',
  'CREATE VIEW', 'TRIGGER',
] as const;

/** Rights that only read */
export const READ_PRIVILEGES = new Set(['SELECT', 'SHOW VIEW']);

export const PRESETS: Record<string, string[]> = {
  read: ['SELECT', 'SHOW VIEW'],
  write: ['SELECT', 'SHOW VIEW', 'INSERT', 'UPDATE', 'DELETE', 'CREATE TEMPORARY TABLES', 'LOCK TABLES', 'EXECUTE'],
  full: [...DATABASE_PRIVILEGES],
};

export class ProvisionError extends Error {}

export interface Grant {
  database: string;
  /** Empty: the whole database */
  tables: string[];
  privileges: string[];
  maxConnections: number;
}

/** The rights, checked against the list for the scope, in a fixed order */
export function normalizePrivileges(privileges: string[], tablesChosen: boolean): string[] {
  const allowed: readonly string[] = tablesChosen ? TABLE_PRIVILEGES : DATABASE_PRIVILEGES;
  const wanted = new Set(privileges.map((p) => p.trim().toUpperCase()));
  for (const p of wanted) {
    if (!allowed.includes(p)) {
      throw new ProvisionError(tablesChosen && DATABASE_PRIVILEGES.includes(p as never)
        ? `${p} can only be given on the whole database, not on single tables`
        : `Unknown right: ${p}`);
    }
  }
  const list = allowed.filter((p) => wanted.has(p));
  if (!list.length) throw new ProvisionError('Choose at least one right');
  return list;
}

export const onlyReads = (privileges: string[]) => privileges.every((p) => READ_PRIVILEGES.has(p));

/** Rights that change anything. An access with them is paused while its connection is protected or synced into */
export const WRITE_PRIVILEGES = DATABASE_PRIVILEGES.filter((p) => !READ_PRIVILEGES.has(p));

const qid = (name: string) => `\`${name.replace(/`/g, '``')}\``;

/**
 * In `db.*` the database reads `_` and `%` as wildcards, backticks or not, so `shop_db` would also cover
 * `shop-db`. There they are escaped: `` `shop\_db`.* ``. As the database of a table-level grant the name
 * is taken literally, as are table names.
 */
const qidForAll = (name: string) => qid(name.replace(/[_%]/g, (c) => `\\${c}`));

/** The statements that give these rights to a user (its name and host are the parameters) */
export function grantStatements(g: Grant): string[] {
  const privs = g.privileges.join(', ');
  if (!g.tables.length) return [`GRANT ${privs} ON ${qidForAll(g.database)}.* TO ?@?`];
  return g.tables.map((t) => `GRANT ${privs} ON ${qid(g.database)}.${qid(t)} TO ?@?`);
}

function explain(e: unknown): ProvisionError {
  const err = e as { errno?: number; message?: string };
  if (err.errno === 1227 || err.errno === 1044 || err.errno === 1045 || err.errno === 1410 || err.errno === 1142) {
    return new ProvisionError(
      `The connection's database user may not create users or give these rights (${err.message}). ` +
      'Use a connection whose user has CREATE USER and the rights to give WITH GRANT OPTION (e.g. root).',
    );
  }
  return new ProvisionError(err.message ?? String(e));
}

async function withAdmin<T>(config: ConnectionConfig, fn: (c: mysql2.Connection) => Promise<T>): Promise<T> {
  const r = await ConnectionFactory.createMySQLConnection(config);
  try {
    return await fn(r.connection);
  } finally {
    await ConnectionFactory.closeMySQLConnection(r).catch(() => {});
  }
}

/**
 * What the database can do. MySQL 8.0.13 and later refuse a new password from a user who does not give the current
 * one (PASSWORD REQUIRE CURRENT). The person never has it, so they cannot replace it in any way of asking. MariaDB
 * and older MySQL have nothing like it.
 */
async function serverKind(c: mysql2.Connection): Promise<{ mariadb: boolean; requireCurrent: boolean }> {
  const [rows] = await c.query<mysql2.RowDataPacket[]>('SELECT VERSION() AS v');
  const version = String(rows[0]?.v ?? '');
  const mariadb = /mariadb/i.test(version);
  const [major, minor, patch] = version.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const requireCurrent = !mariadb && (major > 8 || (major === 8 && (minor > 0 || patch >= 13)));
  return { mariadb, requireCurrent };
}

/**
 * Create the database user behind an access. Its host is the address the
 * database sees DbBackup connect from (through the SSH tunnel, if any), so the
 * user can only log in from there.
 */
export async function createBackendUser(config: ConnectionConfig, g: Grant): Promise<{ user: string; host: string; password: string }> {
  return withAdmin(config, async (c) => {
    try {
      const [who] = await c.query<mysql2.RowDataPacket[]>('SELECT USER() AS u');
      const u = String(who[0].u);
      const host = u.slice(u.lastIndexOf('@') + 1) || '%';
      const user = `dbb_${crypto.randomBytes(6).toString('hex')}`;
      const password = randomPassword(32);
      const { requireCurrent } = await serverKind(c);
      await c.query(
        `CREATE USER ?@? IDENTIFIED BY ? WITH MAX_USER_CONNECTIONS ${Math.floor(g.maxConnections) + 1}${requireCurrent ? ' PASSWORD REQUIRE CURRENT' : ''}`,
        [user, host, password],
      );
      try {
        for (const sql of grantStatements(g)) await c.query(sql, [user, host]);
      } catch (e) {
        await c.query('DROP USER IF EXISTS ?@?', [user, host]).catch(() => {});
        throw e;
      }
      return { user, host, password };
    } catch (e) {
      throw explain(e);
    }
  });
}

/**
 * What the database user behind an access may do:
 * - ACTIVE: its rights, and it can log in;
 * - PAUSED: its write rights are paused (the connection is write-protected or receives a live sync). It keeps only
 *   its read rights, and is locked like OFF, as the gateway lets no session of it in meanwhile;
 * - OFF: the access is turned off or expired, or its owner was suspended. It has no rights and cannot log in.
 *
 * The gateway refusing logins is not enough: scheduled events and triggers the person made run as this user
 * whether anyone is logged in or not, with whatever rights it has.
 */
export type BackendState = 'ACTIVE' | 'PAUSED' | 'OFF';

/** What the database user behind an access should be able to do now, from what DbBackup knows of the access */
export function wantedBackendState(a: {
  enabled: boolean; expiresAt: Date | null; privileges: string[];
  user: { isActive: boolean }; connection: { writeProtected: boolean; liveSyncsAsTarget: unknown[] };
}, now = Date.now()): BackendState {
  if (!a.enabled || !a.user.isActive || (a.expiresAt && a.expiresAt.getTime() <= now)) return 'OFF';
  if (!onlyReads(a.privileges) && (a.connection.writeProtected || a.connection.liveSyncsAsTarget.length > 0)) return 'PAUSED';
  return 'ACTIVE';
}

export interface BackendUser { user: string; host: string }

export interface BackendStateResult {
  /** Events of this user that DbBackup turned off, to turn on again with the access (JSON [schema, name]) */
  pausedEvents: string[];
  /** The user's new password, when it was given one */
  password?: string;
  /**
   * Its triggers (`schema`.`table`.`name`), when it lost rights. A trigger runs with its definer's rights, so until
   * it is removed or the access is on again, the statements that set it off fail
   */
  triggers: string[];
}

const eventKey = (schema: string, name: string) => JSON.stringify([schema, name]);

/**
 * Put the database user behind an access in a state: its rights, whether it can log in, and its scheduled events.
 * `pausedEvents` are the events turned off when it was last paused or turned off; going ACTIVE turns those on again
 * (and only those: ones the person turned off stay off). `rotate`: give it a new password, so that one the person
 * may have set (where the database cannot refuse that) stops working.
 */
export async function setBackendState(
  config: ConnectionConfig, b: BackendUser, g: Grant, state: BackendState,
  opts: { pausedEvents?: string[]; rotate?: boolean } = {},
): Promise<BackendStateResult> {
  return withAdmin(config, async (c) => {
    try {
      const { requireCurrent } = await serverKind(c);
      const who = [b.user, b.host];
      const definer = `${b.user}@${b.host}`;
      const result: BackendStateResult = { pausedEvents: [], triggers: [] };
      if (state !== 'ACTIVE') {
        // First: nothing new gets in, and what is in goes
        await c.query('ALTER USER ?@? ACCOUNT LOCK', who);
        await killSessions(c, b.user);
      }
      await c.query('REVOKE ALL PRIVILEGES, GRANT OPTION FROM ?@?', who);
      const privileges = state === 'ACTIVE' ? g.privileges : state === 'PAUSED' ? g.privileges.filter((p) => READ_PRIVILEGES.has(p)) : [];
      if (privileges.length) for (const sql of grantStatements({ ...g, privileges })) await c.query(sql, who);
      await c.query(`ALTER USER ?@? WITH MAX_USER_CONNECTIONS ${Math.floor(g.maxConnections) + 1}`, who);
      if (requireCurrent) await c.query('ALTER USER ?@? PASSWORD REQUIRE CURRENT', who);
      if (opts.rotate) {
        result.password = randomPassword(32);
        await c.query('ALTER USER ?@? IDENTIFIED BY ?', [...who, result.password]);
      }
      const [events] = await c.query<mysql2.RowDataPacket[]>(
        'SELECT EVENT_SCHEMA AS s, EVENT_NAME AS n, STATUS AS st FROM information_schema.EVENTS WHERE DEFINER = ?', [definer]);
      // The definer is named, or the database makes whoever changes the event its definer: it would run as DbBackup's user
      const alterEvent = (e: mysql2.RowDataPacket, how: 'ENABLE' | 'DISABLE') =>
        c.query(`ALTER DEFINER = ?@? EVENT ${qid(String(e.s))}.${qid(String(e.n))} ${how}`, who);
      if (state === 'ACTIVE') {
        const paused = new Set(opts.pausedEvents ?? []);
        for (const e of events) {
          if (e.st !== 'ENABLED' && paused.has(eventKey(String(e.s), String(e.n)))) await alterEvent(e, 'ENABLE');
        }
        await c.query('ALTER USER ?@? ACCOUNT UNLOCK', who);
      } else {
        const paused = new Set(opts.pausedEvents ?? []);
        for (const e of events) {
          const key = eventKey(String(e.s), String(e.n));
          if (e.st === 'ENABLED') {
            await alterEvent(e, 'DISABLE');
            paused.add(key);
          }
        }
        // Only events that are still there
        const present = new Set(events.map((e) => eventKey(String(e.s), String(e.n))));
        result.pausedEvents = [...paused].filter((k) => present.has(k));
        const [triggers] = await c.query<mysql2.RowDataPacket[]>(
          'SELECT TRIGGER_SCHEMA AS s, EVENT_OBJECT_TABLE AS t, TRIGGER_NAME AS n FROM information_schema.TRIGGERS WHERE DEFINER = ?', [definer]);
        result.triggers = triggers.map((t) => `${t.s}.${t.t}.${t.n}`);
      }
      return result;
    } catch (e) {
      throw explain(e);
    }
  });
}

/** End the user's connections to the database, wherever they come from */
async function killSessions(c: mysql2.Connection, user: string): Promise<void> {
  const [rows] = await c.query<mysql2.RowDataPacket[]>('SELECT ID AS id FROM information_schema.PROCESSLIST WHERE USER = ?', [user]);
  for (const r of rows) await c.query(`KILL ${Number(r.id)}`).catch(() => { /* already gone */ });
}

/** Replace the rights of an existing database user */
export async function updateBackendUser(config: ConnectionConfig, user: string, host: string, g: Grant): Promise<void> {
  await setBackendState(config, { user, host }, g, 'ACTIVE');
}

/** How long dropping the database user behind an access may take, connecting included, before it is given up */
export const DROP_USER_TIMEOUT_MS = 45_000;
/** How long one statement of it may wait for a lock (seconds). MySQL's default is a year */
const DROP_USER_LOCK_WAIT_S = 15;

/**
 * Drop the database user behind an access, after ending what it still runs on the database (the gateway only ends
 * its side of a session). Gives up after `timeoutMs`: a DROP USER waiting on a lock must not hold the request
 * that asked for it (and the page) for ever. DROP USER IF EXISTS, so trying again is safe.
 */
export async function dropBackendUser(
  config: ConnectionConfig, user: string, host: string, timeoutMs = DROP_USER_TIMEOUT_MS,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProvisionError(
      `the database did not finish dropping it within ${Math.round(timeoutMs / 1000)} seconds (it may be waiting on a lock)`,
    )), timeoutMs);
  });
  const drop = withAdmin(config, async (c) => {
    const timeout = Math.max(1000, timeoutMs - 1000);
    try {
      await c.query(`SET SESSION lock_wait_timeout = ${DROP_USER_LOCK_WAIT_S}`).catch(() => undefined);
      // Its own threads, which the gateway closing its side may leave running for a while (a long query).
      // Needs PROCESS / CONNECTION_ADMIN; without them the user is dropped all the same
      const [threads] = await c.query<mysql2.RowDataPacket[]>(
        { sql: 'SELECT ID FROM information_schema.PROCESSLIST WHERE USER = ?', timeout }, [user],
      ).catch(() => [[] as mysql2.RowDataPacket[]]);
      for (const t of threads) {
        const id = Number(t.ID);
        if (Number.isSafeInteger(id) && id > 0) await c.query({ sql: `KILL ${id}`, timeout }).catch(() => undefined);
      }
      await c.query({ sql: 'DROP USER IF EXISTS ?@?', timeout }, [user, host]);
    } catch (e) {
      throw explain(e);
    }
  });
  // Settled after the deadline: nothing is waiting for it any more
  drop.catch(() => undefined);
  try {
    await Promise.race([drop, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Tables of a database, for choosing some */
export async function listTables(config: ConnectionConfig, database: string): Promise<string[]> {
  return withAdmin(config, async (c) => {
    const [rows] = await c.query<mysql2.RowDataPacket[]>(
      'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME', [database]);
    return rows.map((r) => String(r.t));
  });
}

/** The columns of a database's tables (of `tables` only, when some are given), per table, in the table's order */
export async function listColumns(config: ConnectionConfig, database: string, tables: string[] = []): Promise<Record<string, string[]>> {
  return withAdmin(config, async (c) => {
    const [rows] = await c.query<mysql2.RowDataPacket[]>(
      'SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ?'
      + (tables.length ? ' AND TABLE_NAME IN (?)' : '') + ' ORDER BY TABLE_NAME, ORDINAL_POSITION',
      tables.length ? [database, tables] : [database]);
    const out: Record<string, string[]> = {};
    for (const r of rows) (out[String(r.t)] ??= []).push(String(r.c));
    return out;
  });
}
