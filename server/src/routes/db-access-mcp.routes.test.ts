import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import express from 'express';
import { AddressInfo } from 'net';

const findUnique = vi.fn();
const run = vi.fn();
const logAudit = vi.fn(async () => undefined);
vi.mock('../config/database', () => ({ prisma: { dbAccess: { findUnique: (...a: unknown[]) => findUnique(...a) } } }));
vi.mock('../services/audit.service', () => ({ logAudit: (...a: unknown[]) => (logAudit as (...x: unknown[]) => unknown)(...a) }));
vi.mock('../queue/backup.queue', () => ({ addBackupJob: vi.fn(async () => undefined) }));
vi.mock('../services/db-gateway/gateway.service', () => ({ mcpAccessPool: { run: (...a: unknown[]) => run(...a) } }));

import { dbAccessMcpRouter } from './db-access-mcp.routes';
import { McpToolError, hashAccessMcpKey } from '../services/db-gateway/mcp-access.service';

const TOKEN = 'dbbk_dba_test-token';
const row = (over: Record<string, unknown> = {}) => ({
  id: 'acc-1', name: 'Ali (AI)', userId: 'u1', username: 'ali_ai', database: 'shop', mcpRowLimit: 100,
  mcpEnabled: true, user: { isActive: true }, ...over,
});

/** Unit: POST /mcp/db, with the database and the gateway stood in for */
describe('/mcp/db', () => {
  let server: http.Server;
  let base = '';

  beforeAll(async () => {
    const app = express();
    app.use('/mcp/db', express.json({ limit: '1mb' }), dbAccessMcpRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));
  beforeEach(() => {
    findUnique.mockReset();
    run.mockReset();
    logAudit.mockClear();
    findUnique.mockImplementation(async ({ where }: { where: { mcpKeyHash: string } }) => (where.mcpKeyHash === hashAccessMcpKey(TOKEN) ? row() : null));
  });

  const post = async (body: unknown, token = TOKEN) => {
    const r = await fetch(`${base}/mcp/db`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    type Reply = { result: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean; instructions?: string }; error: { code: number } };
    return { status: r.status, json: (await r.json().catch(() => null)) as Reply };
  };
  const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

  it('refuses a wrong token, one of another kind, and an access with AI access off', async () => {
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'dbbk_dba_wrong')).status).toBe(401);
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'dbbk_mcp_other')).status).toBe(401);
    findUnique.mockResolvedValue(row({ mcpEnabled: false }));
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    findUnique.mockResolvedValue(row({ user: { isActive: false } }));
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  it('names the database and the row limit, and lists three tools', async () => {
    const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(init.json.result.instructions).toMatch(/"shop".*"Ali \(AI\)".*100 rows/s);
    const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list.json.result.tools?.map((t) => t.name)).toEqual(['list_tables', 'describe_table', 'run_query']);
  });

  it('runs a query as the access and audits the call', async () => {
    run.mockResolvedValue({ kind: 'rows', columns: ['id'], rows: [[1]], returned: 1, total: 1, cut: null });
    const r = await post(call('run_query', { sql: 'SELECT id FROM orders' }));
    expect(r.json.result.isError).toBe(false);
    expect(JSON.parse(r.json.result.content![0].text)).toEqual({ columns: ['id'], rows: [[1]], returned: 1 });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ id: 'acc-1', username: 'ali_ai', rowLimit: 100 }), expect.any(String), 'SELECT id FROM orders');
    expect(logAudit).toHaveBeenCalledWith('u1', 'MCP_DB_CALL', 'db_access', expect.objectContaining({ tool: 'run_query', ok: true }), expect.anything(), expect.anything());
  });

  it('gives the access\'s column rules to the query, and tells the AI of them', async () => {
    findUnique.mockResolvedValue(row({
      mcpColumnRules: [{ table: 'customers', column: 'email', mode: 'MASK' }, { table: 'shops', column: 'access_token', mode: 'HIDE' }],
      mcpMaskPatterns: true,
    }));
    const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(init.json.result.instructions).toMatch(/may not name at all: shops\.access_token\..*come back starred.*customers\.email/s);
    run.mockResolvedValue({ kind: 'rows', columns: ['email'], rows: [['ham***@c***.com']], returned: 1, total: 1, cut: null, masked: ['email'] });
    const r = await post(call('run_query', { sql: 'SELECT email FROM customers' }));
    expect(JSON.parse(r.json.result.content![0].text).note).toMatch(/The values of email are starred or hidden/);
    expect(run.mock.calls[0][0]).toMatchObject({
      mask: { rules: [{ table: 'customers', column: 'email', mode: 'MASK' }, { table: 'shops', column: 'access_token', mode: 'HIDE' }], patterns: true },
    });
  });

  it('gives no rules for an access without any', async () => {
    run.mockResolvedValue({ kind: 'rows', columns: ['id'], rows: [[1]], returned: 1, total: 1, cut: null });
    await post(call('run_query', { sql: 'SELECT 1' }));
    expect(run.mock.calls[0][0]).not.toHaveProperty('mask');
  });

  it('quotes a table name for describe_table', async () => {
    run.mockResolvedValue({ kind: 'rows', columns: [], rows: [], returned: 0, total: 0, cut: null });
    await post(call('describe_table', { table: 'or`ders' }));
    expect(run.mock.calls[0][2]).toBe('SHOW CREATE TABLE `or``ders`');
  });

  it('answers what the database refused as a tool error', async () => {
    run.mockRejectedValue(new McpToolError("Error 1142: INSERT command denied to user 'dbb_x'"));
    const r = await post(call('run_query', { sql: 'INSERT INTO orders VALUES (1)' }));
    expect(r.json.result).toMatchObject({ isError: true, content: [{ text: "Error 1142: INSERT command denied to user 'dbb_x'" }] });
  });

  it('refuses bad arguments and batches without running anything', async () => {
    expect((await post(call('run_query', { sql: '' }))).json.result.isError).toBe(true);
    expect((await post(call('describe_table', { table: 'x'.repeat(65) }))).json.result.isError).toBe(true);
    expect((await post(call('drop_everything'))).json.result.isError).toBe(true);
    expect((await post([call('run_query', { sql: 'SELECT 1' })])).status).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });
});
