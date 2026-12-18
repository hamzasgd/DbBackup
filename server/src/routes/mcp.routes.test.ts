import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import express from 'express';
import { AddressInfo } from 'net';
import { prisma } from '../config/database';

vi.mock('../queue/backup.queue', () => ({ addBackupJob: vi.fn(async () => undefined) }));

import { hashMcpKey, MCP_TOOLS } from '../services/mcp.service';
import { MCP_TOOL_CATALOG } from '../services/mcp-tool-catalog';
import { mcpRouter } from './mcp.routes';

/** Integration (Postgres): the /mcp JSON-RPC endpoint. */
describe('/mcp', () => {
  let server: http.Server;
  let base = '';
  let userId = '';
  const KEY = `dbbk_mcp_test_${Math.random().toString(36).slice(2)}`;

  beforeAll(async () => {
    const app = express();
    app.use('/mcp', express.json({ limit: '1mb' }), mcpRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));
  beforeEach(async () => {
    userId = (await prisma.user.create({ data: { email: `mcp-${Date.now()}@example.com`, name: 'M', passwordHash: 'h' } })).id;
    await prisma.mcpApiKey.create({ data: { userId, name: 'agent', keyHash: hashMcpKey(KEY), keyPrefix: 'dbbk_mcp', scopes: ['read', 'write'], approvalRequired: true } });
  });

  const post = async (body: unknown) => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    type RpcReply = { result: { pendingApproval?: boolean }; error: { code: number } };
    return { status: r.status, json: (await r.json().catch(() => null)) as RpcReply };
  };
  const call = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'trigger_backup', arguments: { connectionId: 'c' } } });

  it('refuses a JSON-RPC batch before running any of it', async () => {
    const r = await post(Array.from({ length: 50 }, (_, i) => call(i + 1)));
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe(-32600);
    // Nothing ran: no audit rows, no approvals waiting
    expect(await prisma.auditLog.count({ where: { userId, action: 'MCP_CALL' } })).toBe(0);
    expect(await prisma.mcpApproval.count({ where: { userId } })).toBe(0);
  });

  it('answers a single message, and refuses one without a method', async () => {
    const r = await post(call(1));
    expect(r.status).toBe(200);
    expect(r.json.result.pendingApproval).toBe(true);
    expect(await prisma.mcpApproval.count({ where: { userId } })).toBe(1);
    expect((await post({ jsonrpc: '2.0', id: 2 })).json.error.code).toBe(-32600);
  });

  it('lists the tools the key may call, as the catalog describes them', async () => {
    const r = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (r.json.result as unknown as { tools: { name: string; description: string; inputSchema: unknown }[] }).tools;
    // The key has read and write, not admin
    const allowed = MCP_TOOL_CATALOG.filter((t) => t.scope !== 'admin');
    expect(tools).toEqual(allowed.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })));
    expect(tools.map((t) => t.name)).not.toContain('delete_backup');
  });

  it('has code behind every tool in the catalog, and no tool outside it', () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual(MCP_TOOL_CATALOG.map((t) => t.name));
    for (const tool of MCP_TOOLS) {
      expect(typeof tool.handler).toBe('function');
      expect(tool).toMatchObject(MCP_TOOL_CATALOG.find((t) => t.name === tool.name)!);
    }
  });
});
