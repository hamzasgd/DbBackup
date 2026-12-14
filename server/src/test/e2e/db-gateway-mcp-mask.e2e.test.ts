import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import net from 'net';
import { GatewayServer, GatewayAccount } from '../../services/db-gateway/server';
import { passwordHashes, randomPassword } from '../../services/db-gateway/protocol';
import { PRESETS, createBackendUser, dropBackendUser, listColumns } from '../../services/db-gateway/provision';
import { McpAccessPool, answerText, type McpAccess, type QueryAnswer } from '../../services/db-gateway/mcp-access.service';
import { HIDDEN, type MaskConfig } from '../../services/db-gateway/mcp-mask';
import { MARIADB, uniq, myAdmin, engineConfig } from './helpers';

/**
 * Column rules of AI access (MCP) against a real database (E2E_MARIADB_URL): what the database says about where a
 * value comes from is what the rules go by, so this is only proven with one.
 */
describe.skipIf(!MARIADB)('MCP access: hidden and starred columns', () => {
  const db = uniq('e2e_mask');
  const config = () => engineConfig('MYSQL', MARIADB!, db);
  let backend: { user: string; host: string; password: string };
  const account: GatewayAccount = {
    id: 'acc-mask', username: 'mask_ai', ...(() => { const h = passwordHashes(randomPassword(24)); return { hashNative: h.native, hashSha2: h.sha2 }; })(),
    enabled: true, expiresAt: null, maxConnections: 2, database: db, mcpOnly: true,
  };
  const log: string[] = [];
  let gw: GatewayServer;
  let pool: McpAccessPool;
  const mask: MaskConfig = {
    rules: [
      { table: 'customers', column: 'email', mode: 'MASK' },
      { table: 'customers', column: 'phone', mode: 'MASK' },
      { table: 'shops', column: 'access_token', mode: 'HIDE' },
    ],
    patterns: true,
  };
  const access = (m: MaskConfig | null = mask): McpAccess => ({ id: account.id, username: account.username, database: db, rowLimit: 500, ...(m ? { mask: m } : {}) });
  const run = async (sql: string, m: MaskConfig | null = mask) => {
    const a = await pool.run(access(m), '198.51.100.7', sql);
    if (a.kind !== 'rows') throw new Error('expected rows');
    return a as Extract<QueryAnswer, { kind: 'rows' }>;
  };

  beforeAll(async () => {
    await myAdmin(async (c) => {
      await c.query(`CREATE DATABASE \`${db}\``);
      await c.query(`CREATE TABLE \`${db}\`.customers (id INT PRIMARY KEY, email VARCHAR(190), phone VARCHAR(40), note TEXT, meta JSON)`);
      await c.query(`INSERT INTO \`${db}\`.customers VALUES
        (1, 'hamza@casaapps.com', '+923001234567', 'asked to be reached at other@shop.io', '{"cc": "boss@casaapps.com"}'),
        (2, NULL, NULL, 'no contact', NULL)`);
      await c.query(`CREATE TABLE \`${db}\`.shops (id INT PRIMARY KEY, domain VARCHAR(190), access_token VARCHAR(190), customer_id INT)`);
      await c.query(`INSERT INTO \`${db}\`.shops VALUES (7, 'a.myshopify.com', 'shpat_notARealTokenJustATest', 1)`);
      await c.query(`CREATE VIEW \`${db}\`.shop_view AS SELECT id, access_token AS t FROM \`${db}\`.shops`);
    });
    backend = await createBackendUser(config(), { database: db, tables: [], privileges: PRESETS.read, maxConnections: 2 });
    gw = new GatewayServer({
      port: 0, host: '127.0.0.1', requireTls: true, secureContext: () => null,
      hooks: {
        findAccount: async (u) => (u === account.username ? account : null),
        openBackend: async () => {
          const socket = net.connect(Number(MARIADB!.port), MARIADB!.hostname);
          await new Promise((r, j) => { socket.once('connect', r); socket.once('error', j); });
          return { socket, user: backend.user, password: backend.password, trustNetwork: true, release: () => {} };
        },
        sessionStarted: async () => uniq('s'),
        query: (_s, _a, _kind, sql) => { log.push(sql); },
        sessionEnded: () => {},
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

  it('lists the columns to choose from', async () => {
    expect(await listColumns(config(), db, ['shops'])).toEqual({ shops: ['id', 'domain', 'access_token', 'customer_id'] });
    expect(Object.keys(await listColumns(config(), db))).toEqual(expect.arrayContaining(['customers', 'shops']));
  });

  it('shows everything without rules', async () => {
    const a = await run('SELECT email FROM customers WHERE id = 1', null);
    expect(a.rows).toEqual([['hamza@casaapps.com']]);
    expect(a.masked).toBeUndefined();
  });

  it('stars masked columns of SELECT *, and what looks like an e-mail address in the others', async () => {
    const a = await run('SELECT * FROM customers ORDER BY id');
    expect(a.columns).toEqual(['id', 'email', 'phone', 'note', 'meta']);
    const [id, email, phone, note, meta] = a.rows[0];
    expect([id, email, phone, note]).toEqual([1, 'ham***@c***.com', '+92***', 'asked to be reached at oth***@s***.io']);
    expect(typeof meta === 'string' ? JSON.parse(meta) : meta).toEqual({ cc: 'bos***@c***.com' });
    expect(a.rows[1].slice(0, 4)).toEqual([2, null, null, 'no contact']);
    expect(a.masked).toEqual(['email', 'phone']);
    expect(answerText(a)).toMatch(/The values of email, phone are starred or hidden/);
  });

  it('is not fooled by an alias or a join', async () => {
    expect((await run('SELECT c.email AS x, s.domain FROM customers c JOIN shops s ON s.customer_id = c.id')).rows)
      .toEqual([['ham***@c***.com', 'a.myshopify.com']]);
    expect((await run('SELECT `email` AS id, id AS email FROM customers WHERE id = 1')).rows).toEqual([['ham***@c***.com', 1]]);
  });

  it('stars an e-mail address that comes out of an expression over a column without a rule', async () => {
    expect((await run("SELECT CONCAT(note, '') AS n, UPPER(note) AS u FROM customers WHERE id = 1")).rows)
      .toEqual([['asked to be reached at oth***@s***.io', 'ASKED TO BE REACHED AT OTH***@S***.IO']]);
  });

  it('still finds a customer by e-mail, and answers with the id', async () => {
    expect((await run("SELECT id, email FROM customers WHERE email = 'hamza@casaapps.com'")).rows).toEqual([[1, 'ham***@c***.com']]);
  });

  it('refuses a statement that names a hidden column, before it reaches the database', async () => {
    const before = log.length;
    for (const sql of [
      'SELECT access_token FROM shops',
      "SELECT id FROM shops WHERE access_token LIKE 'shpat_0%'",
      'SELECT LEFT(access_token, 8) AS t FROM shops',
    ]) await expect(pool.run(access(), '198.51.100.7', sql)).rejects.toThrow(/`shops`\.`access_token` is hidden from AI access/);
    expect(log.length).toBe(before);
  });

  it('hides a hidden column of SELECT *', async () => {
    const a = await run('SELECT * FROM shops');
    expect(a.rows).toEqual([[7, 'a.myshopify.com', HIDDEN, 1]]);
    expect(a.masked).toEqual(['access_token']);
  });

  it('refuses a starred column inside a function, which would hand it over in another shape', async () => {
    const before = log.length;
    for (const sql of [
      'SELECT REVERSE(email) FROM customers',
      'SELECT HEX(email) FROM customers',
      'SELECT SUBSTRING(email, 1, 6) FROM customers',
      'SELECT TO_BASE64(phone) FROM customers',
      "SELECT id FROM customers WHERE email LIKE 'h%'",
      'SELECT id FROM customers ORDER BY email',
      'SELECT x FROM (SELECT email AS x FROM customers) d',
    ]) await expect(pool.run(access(), '198.51.100.7', sql), sql).rejects.toThrow(/starred for AI access/);
    expect(log.length).toBe(before);
  });

  it('stars a token reached without naming its column', async () => {
    expect((await run('SELECT * FROM shop_view')).rows).toEqual([[7, 'shpat_***']]);
  });
});
