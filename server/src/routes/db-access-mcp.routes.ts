import { Router, Response } from 'express';
import { prisma } from '../config/database';
import { logger } from '../config/logger';
import { logAudit } from '../services/audit.service';
import { mcpAccessPool } from '../services/db-gateway/gateway.service';
import {
  MCP_DB_TOOLS, McpToolError, answerText, hashAccessMcpKey, toolSql, type McpAccess,
} from '../services/db-gateway/mcp-access.service';
import { describeRules, parseColumnRules } from '../services/db-gateway/mcp-mask';
import { JsonRpcRequest, PROTOCOL_VERSION, bearerToken, mcpLimiter, rpcError, rpcResult } from './mcp.routes';

/**
 * AI access (MCP) to one DB access: POST /mcp/db with `Authorization: Bearer dbbk_dba_...`. The token works for
 * that access only, and its queries go through the gateway (see mcp-access.service.ts), with the access's rights.
 */

interface AuthedAccess extends McpAccess {
  name: string;
  userId: string;
}

async function authenticate(header: string | undefined): Promise<AuthedAccess | null> {
  const token = bearerToken(header);
  if (!token || !token.startsWith('dbbk_dba_')) return null;
  const a = await prisma.dbAccess.findUnique({
    where: { mcpKeyHash: hashAccessMcpKey(token) },
    include: { user: { select: { isActive: true } } },
  });
  // Turned off, expired and the like are answered by the gateway's own login, with its own reason
  if (!a || !a.mcpEnabled || a.user.isActive !== true) return null;
  const rules = parseColumnRules(a.mcpColumnRules);
  return {
    id: a.id, name: a.name, userId: a.userId, username: a.username, database: a.database, rowLimit: a.mcpRowLimit,
    ...(rules.length || a.mcpMaskPatterns ? { mask: { rules, patterns: a.mcpMaskPatterns } } : {}),
  };
}

export const dbAccessMcpRouter = Router();

dbAccessMcpRouter.post('/', mcpLimiter, async (req, res: Response) => {
  try {
    const access = await authenticate(req.headers.authorization);
    if (!access) {
      res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Invalid token, or AI access is turned off for this access' } });
      return;
    }
    if (Array.isArray(req.body)) {
      res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'JSON-RPC batches are not supported: send one message per request' } });
      return;
    }
    const msg = req.body as JsonRpcRequest;
    if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
      res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    // Notifications (no id) get a bare 202
    if (msg.id === undefined || msg.id === null) {
      res.status(202).end();
      return;
    }

    switch (msg.method) {
      case 'initialize':
        res.json(rpcResult(msg.id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'dbbackup-db', version: '1.1.0' },
          instructions:
            `SQL access to the MySQL/MariaDB database "${access.database}" through DbBackup, as the access "${access.name}". `
            + `Only what this access is allowed to see and do works; everything run is logged. `
            + `At most ${access.rowLimit} rows come back per query: use WHERE and LIMIT.`
            + (access.mask ? ` ${describeRules(access.mask)}` : ''),
        }));
        return;
      case 'ping':
        res.json(rpcResult(msg.id, {}));
        return;
      case 'tools/list':
        res.json(rpcResult(msg.id, { tools: MCP_DB_TOOLS }));
        return;
      case 'tools/call': {
        const name = String(msg.params?.name ?? '');
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        const started = Date.now();
        let text: string;
        let isError = false;
        try {
          const sql = toolSql(name, typeof args === 'object' && args ? args : {});
          text = answerText(await mcpAccessPool.run(access, req.ip ?? '', sql));
        } catch (e) {
          if (!(e instanceof McpToolError)) throw e;
          text = e.message;
          isError = true;
        }
        await logAudit(access.userId, 'MCP_DB_CALL', 'db_access', {
          id: access.id, access: access.name, tool: name, ok: !isError, ms: Date.now() - started,
        }, req.ip, req.headers['user-agent']);
        res.json(rpcResult(msg.id, { content: [{ type: 'text', text }], isError }));
        return;
      }
      default:
        res.json(rpcError(msg.id, -32601, `Method not found: ${msg.method}`));
    }
  } catch (err) {
    logger.error('DB access MCP endpoint error:', err);
    res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
  }
});
