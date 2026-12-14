import crypto from 'crypto';
import mysql from 'mysql2';
import type { Duplex } from 'stream';
import { fieldModes, maskCell, type AnswerField, type ColumnMode, type MaskConfig } from './mcp-mask';
import { statementRefusal } from './mcp-statement';

/**
 * AI access (MCP) to one DB access. The AI's queries are sent over a MySQL connection *into the gateway*
 * (connectInternal), so they pass the same checks, rights and log as any other client's, and the session is
 * marked MCP. One connection per access, kept while it is used and closed after IDLE_MS.
 */

export const IDLE_MS = 5 * 60_000;
export const QUERY_TIMEOUT_MS = 30_000;
/** A longer text value is cut, with a note */
export const MAX_CELL = 2000;
/** About how much text one answer may hold; past it, further rows are left out */
export const MAX_ANSWER = 1_000_000;

export interface McpAccess {
  id: string;
  username: string;
  database: string;
  rowLimit: number;
  /** Columns the AI may not read in full, and whether e-mail addresses and tokens are starred (see mcp-mask.ts) */
  mask?: MaskConfig;
}

/** Opens a stream into the gateway logged in as the access; null while the gateway is not running */
export type InternalConnector = (login: { username: string; clientIp: string; clientProgram: string }) => Duplex | null;

export class McpToolError extends Error {}

/** A new token for an access: the token itself (shown once), its SHA-256 (stored), and its start (shown) */
export function generateAccessMcpKey(): { raw: string; hash: string; prefix: string } {
  const raw = `dbbk_dba_${crypto.randomBytes(24).toString('base64url')}`;
  return { raw, hash: hashAccessMcpKey(raw), prefix: raw.slice(0, 16) };
}

export function hashAccessMcpKey(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

interface Entry {
  conn: mysql.Connection;
  ready: Promise<void>;
  /** Queries run one after another on the connection */
  tail: Promise<unknown>;
  timer: NodeJS.Timeout | null;
  closed: boolean;
}

export class McpAccessPool {
  private entries = new Map<string, Entry>();

  constructor(private readonly connect: InternalConnector) {}

  private open(access: McpAccess, clientIp: string): Entry {
    const stream = this.connect({ username: access.username, clientIp, clientProgram: 'DbBackup MCP' });
    if (!stream) throw new McpToolError('The DB gateway is not running, so this access cannot be used right now');
    const conn = mysql.createConnection({
      stream,
      user: access.username,
      password: '',
      multipleStatements: false,
      // Whole numbers as numbers, as text only past what JavaScript holds exactly; DECIMAL stays text, exact
      supportBigNumbers: true,
      bigNumberStrings: false,
      dateStrings: true,
      connectTimeout: 15_000,
    });
    const entry: Entry = { conn, ready: Promise.resolve(), tail: Promise.resolve(), timer: null, closed: false };
    const drop = () => {
      if (entry.closed) return;
      entry.closed = true;
      if (entry.timer) clearTimeout(entry.timer);
      if (this.entries.get(access.id) === entry) this.entries.delete(access.id);
      conn.destroy();
    };
    conn.on('error', drop);
    conn.on('end', drop);
    stream.once('close', drop);
    entry.ready = new Promise<void>((resolve, reject) => {
      conn.connect((err) => {
        if (!err) return resolve();
        drop();
        reject(new McpToolError(err.message));
      });
    });
    this.entries.set(access.id, entry);
    return entry;
  }

  private touch(id: string, entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.close(id), IDLE_MS);
    entry.timer.unref();
  }

  /** End the access's MCP session, if it has one (token changed, MCP turned off) */
  close(accessId: string): void {
    const e = this.entries.get(accessId);
    if (!e) return;
    this.entries.delete(accessId);
    e.closed = true;
    if (e.timer) clearTimeout(e.timer);
    // Quit politely; a connection that does not answer is closed anyway
    e.conn.end(() => e.conn.destroy());
    setTimeout(() => e.conn.destroy(), 2000).unref();
  }

  closeAll(): void {
    for (const id of [...this.entries.keys()]) this.close(id);
  }

  get size(): number {
    return this.entries.size;
  }

  /** Run one statement as the access, one at a time per access */
  run(access: McpAccess, clientIp: string, sql: string, timeoutMs = QUERY_TIMEOUT_MS): Promise<QueryAnswer> {
    // Before anything is opened or sent: a statement that names a hidden column, or uses a starred one in a way
    // that would hand it over, never reaches the database
    const refused = statementRefusal(sql, access.mask);
    if (refused) return Promise.reject(new McpToolError(refused));
    let entry = this.entries.get(access.id);
    try {
      if (!entry || entry.closed) entry = this.open(access, clientIp);
    } catch (err) {
      return Promise.reject(err);
    }
    const e = entry;
    const job = e.tail.then(async () => {
      await e.ready;
      if (e.closed) throw new McpToolError('The session was ended: try again');
      try {
        return await runQuery(e.conn, sql, access.rowLimit, timeoutMs, access.mask, () => {
          // Past the timeout the connection is dropped: that is the only way to stop the query from here
          if (this.entries.get(access.id) === e) this.entries.delete(access.id);
          e.closed = true;
          e.conn.destroy();
        });
      } finally {
        if (!e.closed) this.touch(access.id, e);
      }
    });
    e.tail = job.catch(() => {});
    return job;
  }
}

export type QueryAnswer =
  | {
    kind: 'rows'; columns: string[]; rows: unknown[][]; returned: number; total: number; cut: string | null;
    /** The columns of the answer whose values are starred or hidden by a column rule */
    masked?: string[];
  }
  | { kind: 'ok'; affectedRows: number; insertId: number | string; warnings: number };

/** A value as text the AI can read: long text cut, binary data described */
export function cell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return `<binary, ${v.length} bytes>`;
  if (typeof v === 'string') return v.length > MAX_CELL ? `${v.slice(0, MAX_CELL)}… (${v.length} characters, cut)` : v;
  if (typeof v === 'object') {
    const text = JSON.stringify(v);
    return text.length > MAX_CELL ? `${text.slice(0, MAX_CELL)}… (${text.length} characters, cut)` : v;
  }
  return v;
}

function runQuery(
  conn: mysql.Connection, sql: string, rowLimit: number, timeoutMs: number, mask: MaskConfig | undefined, onTimeout: () => void,
): Promise<QueryAnswer> {
  return new Promise((resolve, reject) => {
    let columns: string[] | null = null;
    let modes: (ColumnMode | null)[] = [];
    const rows: unknown[][] = [];
    let total = 0;
    let size = 0;
    let cutBySize = false;
    let ok: QueryAnswer | null = null;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout();
      reject(new McpToolError(`The query took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped`));
    }, timeoutMs);
    // Running the caller's SQL as given is what run_query is for (CodeQL js/sql-injection, dismissed as intended).
    // It is not trusted: it runs over the gateway as the access, so the access's database user and its GRANTs, the
    // gateway's refused commands and the query log all apply, and multipleStatements is off.
    const q = conn.query({ sql, rowsAsArray: true });
    q.on('fields', (fields: AnswerField[] | undefined) => {
      // A statement with several result sets (CALL): the first one is returned. An OK answer has no fields
      if (!columns && fields) {
        columns = fields.map((f) => f.name);
        modes = fieldModes(fields, mask);
      }
    });
    q.on('result', (row: unknown, index?: number) => {
      if (Array.isArray(row)) {
        if (index && index > 0) return;
        total++;
        if (rows.length >= rowLimit || cutBySize) return;
        // Starred or hidden first, then cut: the cut must not be what decides how much of a value is shown
        const r = mask ? row.map((v, i) => cell(maskCell(v, modes[i] ?? null, mask))) : row.map(cell);
        size += JSON.stringify(r).length;
        if (size > MAX_ANSWER) { cutBySize = true; return; }
        rows.push(r);
      } else if (!columns && !ok) {
        const h = row as { affectedRows?: number; insertId?: number | string; warningStatus?: number };
        ok = { kind: 'ok', affectedRows: h.affectedRows ?? 0, insertId: h.insertId ?? 0, warnings: h.warningStatus ?? 0 };
      }
    });
    q.on('error', (err: Error & { errno?: number; sqlMessage?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new McpToolError(err.errno ? `Error ${err.errno}: ${err.sqlMessage ?? err.message}` : err.message));
    });
    q.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (columns) {
        const cut = cutBySize
          ? `Only the first ${rows.length} rows fit in one answer (about ${MAX_ANSWER / 1_000_000} MB): select fewer columns or rows`
          : total > rows.length ? `Only the first ${rows.length} of ${total} rows are returned (the limit for this access): use LIMIT/WHERE to narrow it` : null;
        const masked = columns.filter((_, i) => modes[i]);
        resolve({ kind: 'rows', columns, rows, returned: rows.length, total, cut, ...(masked.length ? { masked } : {}) });
      } else {
        resolve(ok ?? { kind: 'ok', affectedRows: 0, insertId: 0, warnings: 0 });
      }
    });
  });
}

/** `name` quoted as a MySQL identifier */
export function quoteName(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}

export const MCP_DB_TOOLS = [
  {
    name: 'list_tables',
    description: 'List the tables and views this access can see in its database.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'describe_table',
    description: 'Show the CREATE TABLE statement of a table: its columns, types, keys and indexes.',
    inputSchema: {
      type: 'object',
      properties: { table: { type: 'string', description: 'The table name' } },
      required: ['table'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_query',
    description:
      'Run one SQL statement (MySQL/MariaDB) with this access\'s rights. Results are capped: use WHERE and LIMIT. '
      + 'Statements the access has no right to run are refused by the database.',
    inputSchema: {
      type: 'object',
      properties: { sql: { type: 'string', description: 'One SQL statement' } },
      required: ['sql'],
      additionalProperties: false,
    },
  },
] as const;

/** The SQL a tool call runs, or an error for arguments that do not fit */
export function toolSql(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'list_tables':
      return 'SHOW FULL TABLES';
    case 'describe_table': {
      const t = args.table;
      if (typeof t !== 'string' || !t.trim() || t.length > 64) throw new McpToolError('`table` must be a table name (at most 64 characters)');
      return `SHOW CREATE TABLE ${quoteName(t.trim())}`;
    }
    case 'run_query': {
      const sql = args.sql;
      if (typeof sql !== 'string' || !sql.trim()) throw new McpToolError('`sql` must be one SQL statement');
      if (sql.length > 100_000) throw new McpToolError('The statement is too long (at most 100,000 characters)');
      return sql;
    }
    default:
      throw new McpToolError(`Unknown tool: ${name}`);
  }
}

/** The answer as text for the AI */
export function answerText(a: QueryAnswer): string {
  if (a.kind === 'ok') {
    return JSON.stringify({ affectedRows: a.affectedRows, insertId: a.insertId, warnings: a.warnings });
  }
  const notes = [
    a.cut,
    a.masked?.length ? `The values of ${a.masked.join(', ')} are starred or hidden for AI access: work with the row's id instead` : null,
  ].filter(Boolean);
  return JSON.stringify({ columns: a.columns, rows: a.rows, returned: a.returned, ...(notes.length ? { note: notes.join('. ') } : {}) });
}
