import {
  MCP_INSTRUCTIONS,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_INFO,
  MCP_TOOL_CATALOG,
} from './mcp-tool-catalog';

/**
 * The stdio side of DbBackup's MCP server: one JSON-RPC message in, one answer out.
 *
 * DbBackup's MCP server speaks Streamable HTTP at /mcp. Some clients only start a
 * program and talk to it over stdin and stdout. This is that program's logic: it
 * answers the handshake itself and sends everything else to a running DbBackup with
 * the API key, so the key's scope, the approvals and the audit log apply as they do
 * over HTTP. Nothing here reads the database.
 *
 * The tool list comes from DbBackup, so it shows what this key may call. When no
 * DbBackup is set, or it cannot be reached, the list comes from the catalog in this
 * build instead: a client or a directory can then still show what the server offers.
 * A tool call in that state says plainly that it reached no DbBackup.
 */

export interface BridgeOptions {
  /** The MCP endpoint of a running DbBackup, such as https://backups.example.com/mcp */
  url?: string;
  /** An MCP API key of that DbBackup */
  key?: string;
  fetch?: typeof fetch;
  /** How long a forwarded call may take */
  timeoutMs?: number;
}

type RpcId = string | number;

interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

/** Why no DbBackup can be asked, or null when one is set */
export function configProblem(url: string | undefined, key: string | undefined): string | null {
  if (!url) return 'DBBACKUP_MCP_URL is not set. Set it to the MCP endpoint of your DbBackup, such as https://backups.example.com/mcp';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `DBBACKUP_MCP_URL is not a URL: ${url}`;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `DBBACKUP_MCP_URL must start with http:// or https://, not ${parsed.protocol}//`;
  }
  if (parsed.username || parsed.password) return 'DBBACKUP_MCP_URL must not hold a user name or password: the key goes in DBBACKUP_MCP_KEY';
  if (!key) return 'DBBACKUP_MCP_KEY is not set. Create an MCP API key in your DbBackup under Settings, AI/MCP';
  return null;
}

/** True when the key would cross a network unencrypted. host.docker.internal is this machine, seen from a container. */
export function sendsKeyInTheClear(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  return !(host === 'localhost' || host.endsWith('.localhost') || host === 'host.docker.internal' || host === '::1' || /^127\./.test(host));
}

/** The built-in catalog describes the tools at /mcp, not those of another endpoint such as /mcp/db */
function catalogDescribes(url: string | undefined): boolean {
  if (!url) return true;
  try {
    return new URL(url).pathname.replace(/\/+$/, '').endsWith('/mcp');
  } catch {
    return true;
  }
}

const result = (id: RpcId, value: unknown) => ({ jsonrpc: '2.0' as const, id, result: value });
const error = (id: RpcId | null, code: number, message: string) => ({ jsonrpc: '2.0' as const, id, error: { code, message } });

export function createBridge(options: BridgeOptions) {
  const { url, key } = options;
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const problem = configProblem(url, key);

  /** Sends one message to DbBackup. Throws when no answer came back. */
  async function forward(message: RpcMessage, id: RpcId): Promise<unknown> {
    const res = await doFetch(url as string, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(message),
      // A redirect would send the request, and the key with it, somewhere else
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new Error(`it answered HTTP ${res.status} without JSON: is this the MCP endpoint?`);
    }
    if (!body || typeof body !== 'object' || (body as RpcMessage).jsonrpc !== '2.0') {
      throw new Error(`it answered HTTP ${res.status} with something that is not JSON-RPC: is this the MCP endpoint?`);
    }
    // Refusals before the message is read (a bad key, the rate limit) carry no id
    return (body as RpcMessage).id == null ? { ...(body as object), id } : body;
  }

  /** fetch says only "fetch failed": the reason (connection refused, unknown host) is in its cause */
  const unreachable = (err: unknown) => {
    const cause = (err as { cause?: { code?: string; message?: string } } | null)?.cause;
    const why = err instanceof Error ? err.message : String(err);
    const detail = cause?.code ?? cause?.message;
    return `Could not reach DbBackup at ${url}: ${detail ? `${why} (${detail})` : why}`;
  };

  /** The answer to one message, or null when it needs none (a notification) */
  return async function handle(message: unknown): Promise<unknown | null> {
    if (Array.isArray(message)) return error(null, -32600, 'JSON-RPC batches are not supported: send one message per line');
    const msg = message as RpcMessage;
    if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return error(null, -32600, 'Invalid Request');
    if (msg.id === undefined || msg.id === null) return null;
    if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return error(null, -32600, 'Invalid Request');
    const id = msg.id;

    switch (msg.method) {
      case 'initialize':
        return result(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: MCP_SERVER_INFO,
          instructions: MCP_INSTRUCTIONS,
        });

      case 'ping':
        return result(id, {});

      case 'tools/list': {
        const fromCatalog = () => result(id, {
          tools: MCP_TOOL_CATALOG.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        });
        if (problem) return catalogDescribes(url) ? fromCatalog() : error(id, -32000, problem);
        try {
          return await forward(msg, id);
        } catch (err) {
          return catalogDescribes(url) ? fromCatalog() : error(id, -32000, unreachable(err));
        }
      }

      case 'tools/call': {
        const failed = (text: string) => result(id, { content: [{ type: 'text', text }], isError: true });
        if (problem) return failed(`This call reached no DbBackup. ${problem}`);
        try {
          return await forward(msg, id);
        } catch (err) {
          return failed(unreachable(err));
        }
      }

      default:
        if (problem) return error(id, -32601, `Method not found: ${msg.method}`);
        try {
          return await forward(msg, id);
        } catch (err) {
          return error(id, -32000, unreachable(err));
        }
    }
  };
}
