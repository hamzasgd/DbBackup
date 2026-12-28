import { z } from 'zod';

// Common regex patterns
const tableNameRegex = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;
const databaseNameRegex = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;

// Auth schemas
export const registerSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  email: z.string().email('Invalid email format'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  acceptTerms: z.literal(true, { message: 'You must accept the Terms of Service' }),
});

export const loginSchema = z.object({
  email: z.string().email('Invalid email format'),
  password: z.string().min(1, 'Password is required'),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(8, 'New password must be at least 8 characters'),
});

// Connection schemas
// A value fed to a CLI tool (mysqldump/psql/...) must not start with "-", or it
// is parsed as an option (option injection); also reject embedded CR/LF/NUL.
const noOptionInjection = (label: string) =>
  z.string().min(1, `${label} is required`)
    .refine((v) => !v.startsWith('-'), `${label} cannot start with "-"`)
    .refine((v) => !/[\r\n\x00]/.test(v), `${label} contains invalid characters`);

/**
 * psql, pg_dump and pg_restore read a database name with "=" in it, or one that starts with
 * postgresql:// or postgres://, as a connection string: its host and port then replace the
 * connection's own, which are the ones that were checked.
 */
export const isPgConnectionString = (database: string): boolean => /=|^postgres(?:ql)?:\/\//i.test(database);

export const connectionSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  type: z.enum(['MYSQL', 'MARIADB', 'POSTGRESQL', 'MONGODB', 'REDIS']),
  host: noOptionInjection('Host'),
  port: z.number().int().positive('Port must be a positive integer'),
  username: noOptionInjection('Username'),
  password: z.string().optional(),
  database: noOptionInjection('Database'),
  sslEnabled: z.boolean().optional().default(false),
  sslCa: z.string().optional().nullable(),
  sslCert: z.string().optional().nullable(),
  sslKey: z.string().optional().nullable(),
  sshEnabled: z.boolean().optional().default(false),
  sshHost: z.string().optional().nullable(),
  sshPort: z.number().int().positive().optional().nullable(),
  sshUsername: z.string().optional().nullable(),
  sshPrivateKey: z.string().optional(),
  sshPrivateKeyPath: z.string().optional(),
  sshPassphrase: z.string().optional(),
  connectionTimeout: z.number().int().positive().optional(),
  heartbeatEnabled: z.boolean().optional(),
  compressTraffic: z.boolean().optional(),
  writeProtected: z.boolean().optional(),
  expectedBackupHours: z.number().int().positive().optional().nullable(),
}).refine((c) => c.type !== 'POSTGRESQL' || !isPgConnectionString(c.database), {
  path: ['database'],
  message: 'Database must be the name of a database, not a connection string',
});

// Backup schemas
const toolStrategySchema = z.enum(['TUNNEL', 'SSH_SERVER']);

export const backupTriggerSchema = z.object({
  connectionId: z.string().uuid('Invalid connection ID'),
  format: z.enum(['COMPRESSED_SQL', 'PLAIN_SQL', 'CUSTOM', 'DIRECTORY', 'TAR']).optional(),
  /** Where mysqldump runs: TUNNEL (default) or SSH_SERVER */
  strategy: toolStrategySchema.optional(),
});

// Restore schemas
export const restoreSchema = z.object({
  backupId: z.string().uuid('Invalid backup ID'),
  targetConnectionId: z.string().uuid('Invalid connection ID').optional(),
  targetDatabase: z.string().regex(databaseNameRegex, 'Invalid database name').optional(),
  /** Required (the target database's name) when the target is the backup's own source database */
  confirmOverwrite: z.string().max(255).optional(),
  /** Where the restore tool runs: TUNNEL (default) or SSH_SERVER */
  strategy: toolStrategySchema.optional(),
});

// Compare & sync (copy only the differing rows, source → target)
export const dataSyncSchema = z.object({
  sourceConnectionId: z.string().uuid('Invalid source connection ID'),
  targetConnectionId: z.string().uuid('Invalid target connection ID'),
  mode: z.enum(['COMPARE', 'APPLY']),
  tables: z.array(z.string().min(1).max(64)).max(1000).optional(),
  confirmTarget: z.string().max(255).optional(),
  /** Chunks checked at the same time (more is faster but loads both servers more) */
  parallel: z.number().int().min(1).max(8).optional(),
  method: z.enum(['FULL', 'QUICK']).optional(),
});

export const liveSyncSchema = z.object({
  sourceConnectionId: z.string().uuid('Invalid source connection ID'),
  targetConnectionId: z.string().uuid('Invalid target connection ID'),
  confirmTarget: z.string().max(255).optional(),
});

// Database access through the gateway
const accessFields = {
  name: z.string().trim().min(1, 'Name is required').max(100),
  database: z.string().trim().min(1).max(64),
  tables: z.array(z.string().min(1).max(64)).max(500),
  privileges: z.array(z.string().min(1).max(40)).min(1, 'Choose at least one right').max(30),
  maxConnections: z.number().int().min(1).max(50),
  expiresAt: z.string().datetime().nullable(),
};

export const dbAccessCreateSchema = z.object({
  connectionId: z.string().uuid('Invalid connection ID'),
  username: z.string().regex(/^[a-z][a-z0-9_.-]{2,31}$/, 'Login name: 3-32 lowercase letters, digits, _ . or -, starting with a letter').optional(),
  ...accessFields,
  tables: accessFields.tables.optional(),
  maxConnections: accessFields.maxConnections.optional(),
  expiresAt: accessFields.expiresAt.optional(),
  database: accessFields.database.optional(),
});

export const dbAccessUpdateSchema = z.object({
  name: accessFields.name.optional(),
  tables: accessFields.tables.optional(),
  privileges: accessFields.privileges.optional(),
  maxConnections: accessFields.maxConnections.optional(),
  expiresAt: accessFields.expiresAt.optional(),
  enabled: z.boolean().optional(),
});

/** AI access (MCP) of one access: on/off, MCP only, the row limit, or a new token */
export const dbAccessMcpSchema = z.object({
  enabled: z.boolean().optional(),
  mcpOnly: z.boolean().optional(),
  rowLimit: z.number().int().min(1).max(5000).optional(),
  regenerate: z.boolean().optional(),
  /** Columns the AI may not read in full; `table` may be `*` (see mcp-mask.ts). Replaces the list */
  columnRules: z.array(z.object({
    table: z.string().trim().min(1).max(64),
    column: z.string().trim().min(1).max(64),
    mode: z.enum(['MASK', 'HIDE']),
  })).max(200).optional(),
  maskPatterns: z.boolean().optional(),
});

// Schedule schemas
export const scheduleSchema = z.object({
  connectionId: z.string().uuid('Invalid connection ID'),
  name: z.string().min(1, 'Name is required'),
  frequency: z.enum(['HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'CUSTOM']),
  cronExpression: z.string().min(1, 'Cron expression is required'),
  isActive: z.boolean().optional().default(true),
  retentionDays: z.number().int().positive().optional(),
  retentionCount: z.number().int().positive().optional(),
  strategy: toolStrategySchema.optional(),
});

// Migration schemas
export const migrationSchema = z.object({
  sourceConnectionId: z.string().uuid('Invalid source connection ID'),
  targetConnectionId: z.string().uuid('Invalid target connection ID'),
  targetOwnsObjects: z.boolean().optional(),
});

// Export schemas
export const exportSchema = z.object({
  tables: z.array(z.string().regex(tableNameRegex, 'Invalid table name')).min(1, 'At least one table is required'),
  format: z.enum(['json', 'csv', 'sql']),
});

// Refresh token schema
export const refreshTokenSchema = z.object({
  refreshToken: z.string().min(1, 'Refresh token is required'),
});

// Logout schema
export const logoutSchema = z.object({
  refreshToken: z.string().optional(),
});
// Super admin: create an account, or set a new password on one
export const adminCreateUserSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  email: z.string().trim().email('Invalid email format'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});
export const adminResetPasswordSchema = z.object({
  newPassword: z.string().min(8, 'New password must be at least 8 characters'),
});

// Super admin: suspend/reactivate a user (admin.routes.ts → setUserStatus)
export const adminUserStatusSchema = z.object({
  isActive: z.boolean(),
});

// Super admin: change a user's storage quota in GB (null = unlimited)
export const adminUserQuotaSchema = z.object({
  storageQuotaGb: z.number().positive().nullable(),
});

// Super admin: change a user's max connection count (null = unlimited)
export const adminConnectionLimitSchema = z.object({
  connectionLimit: z.number().int().positive().nullable(),
});

// Super admin: change a user's max backup retention in days (null = unlimited)
export const adminRetentionLimitSchema = z.object({
  maxRetentionDays: z.number().int().positive().nullable(),
});

// Database monitors: a threshold left out keeps its value, null goes back to the default
const monitorThreshold = z.number().finite().min(0).max(1_000_000).nullable().optional();
export const monitorUpdateSchema = z.object({
  enabled: z.boolean().optional(),
  warnAt: monitorThreshold,
  critAt: monitorThreshold,
  options: z.object({
    // Database growth: the disk the database is on, for a "full in N days" estimate; null clears it
    diskBytes: z.number().int().positive().max(1e16).nullable().optional(),
  }).strict().optional(),
}).strict();
