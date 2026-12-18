/**
 * The MCP tools at /mcp: what each one is called, what it says it does, the scope a key
 * needs to call it and the arguments it takes.
 *
 * This is kept apart from the code that runs the tools (mcp.service.ts) so that it can be
 * read without a database: the stdio bridge (mcp-stdio.ts) lists the tools from here when
 * it has no DbBackup to ask.
 */

export type McpScope = 'read' | 'write' | 'admin';

export interface McpToolInfo {
  name: string;
  description: string;
  scope: McpScope;
  inputSchema: Record<string, unknown>;
}

/** The protocol revision the server answers with */
export const MCP_PROTOCOL_VERSION = '2025-06-18';

export const MCP_SERVER_INFO = { name: 'dbbackup', version: '1.1.0' };

export const MCP_INSTRUCTIONS =
  'DbBackup — database backup management. Scoped API key; destructive tools need the admin scope. Every call is audited.';

export const MCP_TOOL_CATALOG: McpToolInfo[] = [
  {
    name: 'list_connections',
    description: 'List database connections with type, database, SSH-tunnel and heartbeat status.',
    scope: 'read',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'connection_test',
    description: 'Test connectivity for one connection (runs SELECT VERSION()).',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: { connectionId: { type: 'string' } },
      required: ['connectionId'],
    },
  },
  {
    name: 'list_backups',
    description: 'List recent backups (status, size, storage, verification).',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', default: 10, maximum: 50 } },
    },
  },
  {
    name: 'get_backup',
    description: 'Get one backup by id (status, progress, error).',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: { backupId: { type: 'string' } },
      required: ['backupId'],
    },
  },
  {
    name: 'trigger_backup',
    description: 'Trigger a new backup for a connection. Returns the backupId — poll get_backup for progress.',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        connectionId: { type: 'string' },
        format: { type: 'string', enum: ['COMPRESSED_SQL', 'PLAIN_SQL', 'CUSTOM', 'DIRECTORY', 'TAR'] },
      },
      required: ['connectionId'],
    },
  },
  {
    name: 'heartbeat_status',
    description: 'Heartbeat health for one connection: current status, 24h uptime %, average latency, recent checks.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: { connectionId: { type: 'string' } },
      required: ['connectionId'],
    },
  },
  {
    name: 'monitor_status',
    description: 'Database monitors (connections in use, long-running queries, lock waits, deadlocks, slow queries, response time, '
      + 'reads from disk, replication lag, database growth, open files, PostgreSQL idle transactions, transaction ID age and '
      + 'dead rows, Redis memory, MongoDB cache, database accesses at their limit, failed gateway logins, refused statements, '
      + 'AI (MCP) activity, accesses about to expire, backup size change and duration): '
      + 'each one\'s level (OK, WARNING, CRITICAL, UNKNOWN), value and thresholds. With connectionId, that connection only.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: { connectionId: { type: 'string' } },
    },
  },
  {
    name: 'storage_usage',
    description: 'Storage usage for local disk, Google Drive and S3 budget, with the alert threshold.',
    scope: 'read',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'activity_log',
    description: 'Recent audit events (logins, backups, changes) for this account.',
    scope: 'read',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', default: 20, maximum: 100 } },
    },
  },
  {
    name: 'verify_backup',
    description: 'Re-verify a completed backup (downloads from S3/Drive if the local copy is gone).',
    scope: 'write',
    inputSchema: {
      type: 'object',
      properties: { backupId: { type: 'string' } },
      required: ['backupId'],
    },
  },
  {
    name: 'delete_backup',
    description: 'PERMANENTLY delete a backup (files on local/S3/Drive + record). Admin scope required.',
    scope: 'admin',
    inputSchema: {
      type: 'object',
      properties: { backupId: { type: 'string' } },
      required: ['backupId'],
    },
  },
];

/** The catalog entry for a tool, by name */
export function catalogTool(name: string): McpToolInfo {
  const tool = MCP_TOOL_CATALOG.find((t) => t.name === name);
  if (!tool) throw new Error(`No MCP tool named "${name}" in the catalog`);
  return tool;
}

/** What tools/list answers with: the tools a key with these scopes may call */
export function catalogSummaries(scopes: McpScope[]) {
  return MCP_TOOL_CATALOG
    .filter((t) => scopes.includes(t.scope))
    .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
}
