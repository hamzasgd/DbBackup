import api from '../lib/api'

export interface GatewayStatus {
  running: boolean
  port: number | null
  publicHost: string | null
  requireTls: boolean
  tls: { configured: boolean; subject: string | null; validTo: string | null; error: string | null }
  problem: string | null
  presets: Record<'read' | 'write' | 'full', string[]>
  databasePrivileges: string[]
  tablePrivileges: string[]
}

export interface DbAccess {
  id: string
  name: string
  username: string
  connectionId: string
  connectionName: string | null
  database: string
  /** Empty: the whole database */
  tables: string[]
  privileges: string[]
  maxConnections: number
  enabled: boolean
  expiresAt: string | null
  lastUsedAt: string | null
  createdAt: string
  activeSessions: number
  /** AI access (MCP): its own endpoint and token, for this access only */
  mcpEnabled: boolean
  /** Only through MCP: password logins are refused */
  mcpOnly: boolean
  mcpRowLimit: number
  /** The start of the token, to recognise it */
  mcpKeyPrefix: string | null
  /** Columns an AI session may not read in full */
  mcpColumnRules: ColumnRule[]
  /** Also star anything in an AI answer that looks like an e-mail address or a token */
  mcpMaskPatterns: boolean
}

/** MASK: values come back starred, the column can still be filtered on. HIDE: the column cannot be used at all */
export type ColumnMode = 'MASK' | 'HIDE'

export interface ColumnRule {
  /** A table name, or `*` for the column in any table */
  table: string
  column: string
  mode: ColumnMode
}

/** What to put in DBeaver, DbGate or the mysql client */
export interface ClientSettings {
  host: string
  port: number
  username: string
  password: string | null
  database: string
  ssl: string
  /** The CA file to download and point the client at; null when the gateway's certificate cannot be verified */
  sslCa: string | null
  /** Why the client cannot verify the gateway's certificate */
  sslNote: string | null
  url: string
  command: string
}

export interface AccessSession {
  id: string
  clientIp: string
  clientProgram: string | null
  /** What the client said about itself at login (_client_name, _os, _pid, ...). Self-reported; null if none was sent */
  clientAttrs: Record<string, string> | null
  /** GATEWAY: logged in with the password. MCP: through DbBackup's MCP endpoint (an AI agent) */
  source: 'GATEWAY' | 'MCP'
  serverVersion: string | null
  startedAt: string
  endedAt: string | null
  queries: number
  bytesIn: number
  bytesOut: number
  error: string | null
}

export interface AccessQuery {
  id: string
  at: string
  kind: 'QUERY' | 'PREPARE' | 'EXECUTE' | 'COMMAND' | 'USE' | 'BLOCKED'
  sql: string
  /** How the database answered; null if it never did, or for statements logged before this was recorded */
  status: 'OK' | 'ERROR' | null
  errorCode: number | null
  error: string | null
}

export interface AccessInput {
  connectionId: string
  name: string
  username?: string
  database?: string
  tables?: string[]
  privileges: string[]
  maxConnections?: number
  expiresAt?: string | null
}

export const dbAccessApi = {
  status: () => api.get<{ success: boolean; data: GatewayStatus }>('/db-access/status'),
  /** The root certificate that clients verify the gateway with (PEM) */
  ca: () => api.get<string>('/db-access/status/ca', { responseType: 'text' }),
  list: () => api.get<{ success: boolean; data: { accesses: DbAccess[] } }>('/db-access'),
  tables: (connectionId: string, database?: string) =>
    api.get<{ success: boolean; data: { database: string; tables: string[] } }>('/db-access/tables', { params: { connectionId, database } }),
  create: (data: AccessInput) =>
    api.post<{ success: boolean; data: { access: DbAccess; settings: ClientSettings } }>('/db-access', data),
  update: (id: string, data: Partial<Omit<AccessInput, 'connectionId' | 'username' | 'database'>> & { enabled?: boolean }) =>
    api.patch<{ success: boolean; data: { access: DbAccess; warning?: string | null } }>(`/db-access/${id}`, data),
  /** The columns of the tables the access covers, per table */
  columns: (id: string) => api.get<{ success: boolean; data: { columns: Record<string, string[]> } }>(`/db-access/${id}/columns`),
  setMcp: (id: string, data: {
    enabled?: boolean; mcpOnly?: boolean; rowLimit?: number; regenerate?: boolean; columnRules?: ColumnRule[]; maskPatterns?: boolean
  }) =>
    api.post<{ success: boolean; data: { access: DbAccess; token: string | null } }>(`/db-access/${id}/mcp`, data),
  resetPassword: (id: string) => api.post<{ success: boolean; data: { settings: ClientSettings } }>(`/db-access/${id}/password`),
  // The server gives up on dropping the database user after 45 s; this is the backstop so the page never waits for ever
  remove: (id: string, force = false) =>
    api.delete<{ success: boolean; data: { warning: string | null } }>(`/db-access/${id}`, { params: force ? { force: 'true' } : {}, timeout: 90_000 }),
  // The newest `limit` sessions of an access, and how many it has
  sessions: (id: string, limit?: number) => api.get<{ success: boolean; data: { sessions: AccessSession[]; total: number } }>(
    `/db-access/${id}/sessions`, { params: limit ? { limit } : undefined }),
  // The first `limit` statements of a session, and how many it has
  queries: (sessionId: string, limit?: number) => api.get<{ success: boolean; data: { queries: AccessQuery[]; total: number } }>(
    `/db-access/sessions/${sessionId}/queries`, { params: limit ? { limit } : undefined }),
  closeSession: (sessionId: string) => api.post(`/db-access/sessions/${sessionId}/close`),
}
