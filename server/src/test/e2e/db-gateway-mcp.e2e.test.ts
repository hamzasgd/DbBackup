import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import net from 'net';
import { GatewayServer, GatewayAccount, QueryKind, SessionInfo } from '../../services/db-gateway/server';
import { passwordHashes, randomPassword } from '../../services/db-gateway/protocol';
import { PRESETS, createBackendUser, dropBackendUser } from '../../services/db-gateway/provision';
import { McpAccessPool } from '../../services/db-gateway/mcp-access.service';
import { MARIADB, uniq, myAdmin, engineConfig } from './helpers';

/**
 * AI access (MCP) against a real database (E2E_MARIADB_URL): the MCP pool logs in to the gateway in-process,
 * as an access whose database user DbBackup made with read rights on one of two tables.
 */
describe.skipIf(!MARIADB)('MCP access through the gateway', () => {
  const db = uniq('e2e_mcp');
  const config = () => engineConfig('MYSQL', MARIADB!, db);
  let backend: { user: string; host: string; password: string };
  const account: GatewayAccount = {
    id: 'acc-mcp', username: 'ali_ai', ...(() => { const h = passwordHashes(randomPassword(24)); return { hashNative: h.native, hashSha2: h.sha2 }; })(),
    enabled: true, expiresAt: null, maxConnections: 2, database: db, mcpOnly: true,
  };
  const log: { kind: QueryKind; sql: string }[] = [];
  const infos: SessionInfo[] = [];
  const ended: string[] = [];
  let gw: GatewayServer;
  let pool: McpAccessPool;
  const access = (rowLimit = 500) => ({ id: account.id, username: account.username, database: db, rowLimit });

  beforeAll(async () => {
    await myAdmin(async (c) => {
      await c.query(`CREATE DATABASE \`${db}\``);
      await c.query(`CREATE TABLE \`${db}\`.orders (id INT PRIMARY KEY, total DECIMAL(10,2), doc JSON, note TEXT, raw BLOB, at DATETIME)`);
      await c.query(`INSERT INTO \`${db}\`.orders VALUES
        (1, 10.50, '{"a": 1}', 'first', X'00ff', '2026-12-01 10:00:00'),
        (2, 99999999.99, NULL, REPEAT('x', 5000), NULL, NULL),
        (3, 0, NULL, 'third', NULL, NULL)`);
      await c.query(`CREATE TABLE \`${db}\`.secrets (id INT PRIMARY KEY, value TEXT)`);
      await c.query(`INSERT INTO \`${db}\`.secrets VALUES (1, 'hidden')`);
    });
    backend = await createBackendUser(config(), { database: db, tables: ['orders'], privileges: PRESETS.read, maxConnections: 2 });

    gw = new GatewayServer({
      port: 0, host: '127.0.0.1', requireTls: true, secureContext: () => null,
      hooks: {
        findAccount: async (u) => (u === account.username ? account : null),
        openBackend: async () => {
          const socket = net.connect(Number(MARIADB!.port), MARIADB!.hostname);
          await new Promise((r, j) => { socket.once('connect', r); socket.once('error', j); });
          return { socket, user: backend.user, password: backend.password, trustNetwork: true, release: () => {} };
        },
        sessionStarted: async (info) => { infos.push(info); return uniq('s'); },
        query: (_s, _a, kind, sql) => { log.push({ kind, sql }); },
        sessionEnded: (id) => { ended.push(id); },
      },
    });
    await gw.start();
    pool = new McpAccessPool((login) => gw.connectInternal(login));
  }, 60_000);

  afterAll(async () => {
    pool?.closeAll();
    await gw?.stop();
    if (backend) await dropBackendUser(config(), backend.user, backend.host).catch(() => {});
    await myAdmin(async (c) => { await c.query(`DROP DATABASE IF EXISTS \`${db}\``); });
  });

  it('lists only the tables the access has rights on', async () => {
    const a = await pool.run(access(), '198.51.100.7', 'SHOW FULL TABLES');
    expect(a.kind === 'rows' && a.rows).toEqual([['orders', 'BASE TABLE']]);
    expect(infos[0]).toMatchObject({ source: 'MCP', clientIp: '198.51.100.7', clientProgram: 'DbBackup MCP' });
  });

  it('reads rows with every kind of value, cutting long text and describing binary data', async () => {
    const a = await pool.run(access(), '198.51.100.7', 'SELECT * FROM orders ORDER BY id');
    if (a.kind !== 'rows') throw new Error('expected rows');
    expect(a.columns).toEqual(['id', 'total', 'doc', 'note', 'raw', 'at']);
    const [id, total, doc, ...rest] = a.rows[0];
    expect([id, total, ...rest]).toEqual([1, '10.50', 'first', '<binary, 2 bytes>', '2026-12-01 10:00:00']);
    // MySQL sends a JSON column as JSON (an object here); on MariaDB JSON is LONGTEXT, so it comes as its text
    expect(typeof doc === 'string' ? JSON.parse(doc) : doc).toEqual({ a: 1 });
    expect(a.rows[1][1]).toBe('99999999.99');
    expect(String(a.rows[1][3])).toMatch(/^x{2000}… \(5000 characters, cut\)$/);
    expect(a.cut).toBeNull();
  });

  it('describes a table', async () => {
    const a = await pool.run(access(), '198.51.100.7', 'SHOW CREATE TABLE `orders`');
    expect(a.kind === 'rows' && String(a.rows[0][1])).toMatch(/^CREATE TABLE `orders`/);
  });

  it('keeps to the row limit', async () => {
    const a = await pool.run(access(2), '198.51.100.7', 'SELECT id FROM orders ORDER BY id');
    expect(a).toMatchObject({ kind: 'rows', rows: [[1], [2]], returned: 2, total: 3 });
    expect(a.kind === 'rows' && a.cut).toMatch(/first 2 of 3 rows/);
  });

  it('is refused by the database for a table or a right it was not given', async () => {
    await expect(pool.run(access(), '198.51.100.7', 'SELECT * FROM secrets')).rejects.toThrow(/^Error 1142: SELECT command denied/);
    await expect(pool.run(access(), '198.51.100.7', 'INSERT INTO orders (id) VALUES (9)')).rejects.toThrow(/^Error 1142: INSERT command denied/);
    await expect(pool.run(access(), '198.51.100.7', 'DROP TABLE orders')).rejects.toThrow(/^Error 1142: DROP command denied/);
  });

  it('runs one statement at a time', async () => {
    await expect(pool.run(access(), '198.51.100.7', 'SELECT 1; SELECT 2')).rejects.toThrow(/^Error 1064/);
  });

  it('cannot change its own database user, and its session goes on', async () => {
    await expect(pool.run(access(), '198.51.100.7', "ALTER USER CURRENT_USER() IDENTIFIED BY 'taken-over'"))
      .rejects.toThrow(/^Error 1227: The DbBackup gateway does not allow changing the password/);
    expect(log.some((l) => l.kind === 'BLOCKED' && l.sql.startsWith('ALTER USER'))).toBe(true);
    await expect(pool.run(access(), '198.51.100.7', 'SELECT 2 AS two')).resolves.toMatchObject({ rows: [[2]] });
  });

  it('logs everything it ran, in one session', () => {
    expect(log.map((l) => l.sql)).toEqual(expect.arrayContaining(['SHOW FULL TABLES', 'SELECT * FROM orders ORDER BY id', 'SELECT * FROM secrets']));
    expect(infos).toHaveLength(1);
  });

  it('stops a query past its timeout, and the next call starts a new session', async () => {
    await expect(pool.run(access(), '198.51.100.7', 'SELECT SLEEP(5)', 1000)).rejects.toThrow(/longer than 1 seconds/);
    expect(pool.size).toBe(0);
    await expect(pool.run(access(), '198.51.100.7', 'SELECT 1 AS one')).resolves.toMatchObject({ rows: [[1]] });
    expect(infos).toHaveLength(2);
  }, 20_000);

  it('ends when the access is closed', async () => {
    gw.closeAccount(account.id, 'The access was turned off');
    const end = Date.now() + 5000;
    while (pool.size > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(pool.size).toBe(0);
  });
});
