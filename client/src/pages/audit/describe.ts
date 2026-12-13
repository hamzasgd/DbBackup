import type { AuditLog } from '../../services/audit.service'

/*
 * Turns a stored audit row ("UPDATE" on "storage_settings" with a bag of
 * details) into something a person can read: what happened, to what, who or
 * what did it, and whether it is good or bad news.
 */

export type Tone = 'bad' | 'warn' | 'good' | 'plain'
export type Category = 'backups' | 'security' | 'ai' | 'health' | 'changes'

export const CATEGORIES: { id: Category; label: string; blurb: string }[] = [
  { id: 'backups', label: 'Backups & restores', blurb: 'Backups made, restored, verified, downloaded or cleared out' },
  { id: 'health', label: 'Health', blurb: 'Databases going down or coming back, monitors changing level, storage filling up' },
  { id: 'security', label: 'Sign-ins & security', blurb: 'Sign-ins, passwords, passkeys, devices and blocked attempts' },
  { id: 'ai', label: 'AI agents', blurb: 'What AI agents did through their keys, and changes to those keys' },
  { id: 'changes', label: 'Changes', blurb: 'Things you created, changed, deleted, tested or synced' },
]

interface Kind { title: string; category: Category; tone?: Tone }

// CREATE, UPDATE, DELETE and TEST are generic: the resource says what they were done to
const KINDS: Record<string, Kind> = {
  BACKUP_COMPLETED: { title: 'Backup completed', category: 'backups', tone: 'good' },
  BACKUP_FAILED: { title: 'Backup failed', category: 'backups', tone: 'bad' },
  BACKUP_STALE: { title: 'A backup did not run when expected', category: 'backups', tone: 'warn' },
  TRIGGER: { title: 'Backup started by hand', category: 'backups' },
  RESTORE: { title: 'Backup restored', category: 'backups', tone: 'good' },
  RESTORE_FAILED: { title: 'Restore failed', category: 'backups', tone: 'bad' },
  RESTORE_DRY_RUN: { title: 'Restore checked without changing anything', category: 'backups' },
  VERIFY: { title: 'Backup file verified', category: 'backups' },
  DOWNLOAD: { title: 'Backup downloaded', category: 'backups' },
  RETENTION_SWEEP: { title: 'Old backups cleared out', category: 'backups' },
  DRILL_START: { title: 'Restore drill started', category: 'backups' },
  DRILL_PASSED: { title: 'Restore drill passed', category: 'backups', tone: 'good' },
  DRILL_FAILED: { title: 'Restore drill failed', category: 'backups', tone: 'bad' },
  DRILL_CANCELLED: { title: 'Restore drill cancelled', category: 'backups', tone: 'warn' },

  HEARTBEAT_DOWN: { title: 'Database stopped answering', category: 'health', tone: 'bad' },
  HEARTBEAT_RECOVERED: { title: 'Database is answering again', category: 'health', tone: 'good' },
  MONITOR_LEVEL: { title: 'A monitor changed level', category: 'health', tone: 'warn' },
  MONITOR_UPDATE: { title: 'Monitor settings changed', category: 'health' },
  STORAGE_THRESHOLD: { title: 'Storage passed its alert level', category: 'health', tone: 'warn' },

  LOGIN: { title: 'Signed in', category: 'security' },
  PASSKEY_LOGIN: { title: 'Signed in with a passkey', category: 'security' },
  LOGOUT: { title: 'Signed out', category: 'security' },
  REGISTER: { title: 'Account created', category: 'security' },
  LOGIN_FAILED: { title: 'Sign-in failed', category: 'security', tone: 'bad' },
  PASSKEY_LOGIN_FAILED: { title: 'Passkey sign-in failed', category: 'security', tone: 'bad' },
  PASSWORD_CHANGE: { title: 'Password changed', category: 'security', tone: 'warn' },
  PASSWORD_LOGIN_ENABLED: { title: 'Password sign-in turned on', category: 'security', tone: 'warn' },
  PASSWORD_LOGIN_DISABLED: { title: 'Password sign-in turned off', category: 'security' },
  PASSKEY_REGISTERED: { title: 'Passkey added', category: 'security' },
  PASSKEY_REGISTER_FAILED: { title: 'Adding a passkey failed', category: 'security', tone: 'bad' },
  PASSKEY_REMOVED: { title: 'Passkey removed', category: 'security', tone: 'warn' },
  SESSION_REVOKE: { title: 'A device was signed out', category: 'security' },
  SESSIONS_REVOKE_ALL: { title: 'All other devices were signed out', category: 'security', tone: 'warn' },
  LOGIN_IP_LOCKOUT: { title: 'An address was locked out after failed sign-ins', category: 'security', tone: 'bad' },
  LOGIN_IP_LOCKED: { title: 'Sign-in refused from a locked-out address', category: 'security', tone: 'bad' },
  LOGIN_BRUTE_FORCE_SUSPECT: { title: 'Someone may be guessing your password', category: 'security', tone: 'bad' },
  LOGIN_BLOCKED_LOCKDOWN: { title: 'Sign-in blocked by lockdown', category: 'security', tone: 'warn' },
  LOGIN_BLOCKED_PASSKEY_ONLY: { title: 'Password sign-in refused: this account is passkey-only', category: 'security', tone: 'warn' },
  ADMIN_ACCESS_DENIED: { title: 'Admin page refused', category: 'security', tone: 'bad' },
  ADMIN_VIEW_USER: { title: 'Admin looked at a user', category: 'security' },
  ADMIN_SUSPEND: { title: 'Admin suspended or reactivated a user', category: 'security', tone: 'warn' },
  ADMIN_PROMOTED: { title: 'A user was made admin', category: 'security', tone: 'warn' },
  ADMIN_SET_QUOTA: { title: 'Admin changed a storage quota', category: 'security' },
  ADMIN_SET_CONNECTION_LIMIT: { title: 'Admin changed a connection limit', category: 'security' },
  ADMIN_SET_RETENTION_LIMIT: { title: 'Admin changed a retention limit', category: 'security' },

  MCP_CALL: { title: 'An AI agent used a tool', category: 'ai' },
  MCP_DB_CALL: { title: 'An AI agent ran a database query', category: 'ai' },
  MCP_KEY_CREATE: { title: 'AI agent key created', category: 'ai' },
  MCP_KEY_ROTATE: { title: 'AI agent key replaced', category: 'ai' },
  MCP_KEY_REVOKE: { title: 'AI agent key revoked', category: 'ai', tone: 'warn' },
  MCP_APPROVE: { title: 'You approved an AI agent request', category: 'ai', tone: 'good' },
  MCP_DENY: { title: 'You refused an AI agent request', category: 'ai', tone: 'warn' },

  TEST: { title: 'Tested', category: 'changes' },
  CREATE: { title: 'Created', category: 'changes' },
  UPDATE: { title: 'Changed', category: 'changes' },
  DELETE: { title: 'Deleted', category: 'changes', tone: 'warn' },
  APPLY: { title: 'Changes applied', category: 'changes' },
  DATA_SYNC: { title: 'Data synced between two databases', category: 'changes' },
  DATA_COMPARE: { title: 'Two databases compared', category: 'changes' },
  LIVE_SYNC_START: { title: 'Live sync started', category: 'changes' },
  LIVE_SYNC_STOP: { title: 'Live sync stopped', category: 'changes' },
  BUNDLE_EXPORT: { title: 'Settings exported', category: 'changes' },
  BUNDLE_IMPORT: { title: 'Settings imported', category: 'changes', tone: 'warn' },
  GOOGLE_DRIVE: { title: 'Google Drive link changed', category: 'changes' },
}

const GENERIC = new Set(['CREATE', 'UPDATE', 'DELETE', 'TEST'])

const NOUNS: Record<string, string> = {
  user: 'your account',
  connection: 'a connection',
  backup: 'a backup',
  schedule: 'a schedule',
  storage_settings: 'storage settings',
  notification_settings: 'notification settings',
  migration: 'a migration',
  sync_config: 'a sync',
  monitor: 'a monitor',
  db_access: 'a database access',
  mcp_key: 'an AI agent key',
}
const noun = (resource: string) => NOUNS[resource] ?? resource.replaceAll('_', ' ')
const sentence = (action: string) => {
  const s = action.replaceAll('_', ' ').toLowerCase()
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/** The actions in a category, for asking the server for just those */
export const actionsIn = (category: Category) =>
  Object.entries(KINDS).filter(([, k]) => k.category === category).map(([action]) => action)

/** The actions that are bad news or want a look */
export const PROBLEM_ACTIONS = Object.entries(KINDS)
  .filter(([action, k]) => k.tone === 'bad' || (k.tone === 'warn' && !GENERIC.has(action) && /STALE|THRESHOLD|LEVEL|BLOCKED|CANCELLED/.test(action)))
  .map(([action]) => action)

// Not problems, but worth hearing about without going to look
const NEWSWORTHY = ['HEARTBEAT_RECOVERED', 'RESTORE', 'DRILL_PASSED', 'MCP_KEY_CREATE', 'MCP_KEY_ROTATE', 'PASSKEY_REGISTERED', 'REGISTER']

/**
 * What the alerts bubble shows: every problem, everything that wants a look,
 * and the few pieces of good or notable news above. Routine events (a backup
 * completing, a sign-in, an agent's query) stay in the Activity log.
 */
export const ALERT_ACTIONS = Object.entries(KINDS)
  .filter(([action, k]) => !GENERIC.has(action) && (k.tone === 'bad' || k.tone === 'warn' || NEWSWORTHY.includes(action)))
  .map(([action]) => action)

/** The page where an event can be acted on */
export function pageFor(log: AuditLog): string {
  if (log.action.startsWith('MONITOR_')) return '/monitors'
  if (log.action.startsWith('HEARTBEAT_')) return '/connections'
  if (log.action === 'STORAGE_THRESHOLD') return '/settings'
  if (KINDS[log.action]?.category === 'backups') return '/backups'
  return '/audit'
}

/** Sign-ins that failed or were refused: whoever tried is not known to be the account's owner */
const UNPROVEN = /^(PASSKEY_)?LOGIN_(FAILED|IP_LOCKOUT|IP_LOCKED|BRUTE_FORCE_SUSPECT|BLOCKED_)/

export interface Described {
  /** What happened: "Backup completed", "Changed a schedule" */
  title: string
  /** What it happened to, when the details name it: "orders-db" */
  subject: string | null
  /** Short extra facts: "182 MB", "3 attempts" */
  facts: string[]
  /** The error, when there is one */
  error: string | null
  tone: Tone
  category: Category
  /** Who or what did it */
  actor: 'you' | 'agent' | 'automatic'
  actorLabel: string
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : typeof v === 'number' ? String(v) : null)

/**
 * `names` maps a connection's id to its name. Many rows (a failed backup, a
 * restore) record only the id, and without the name nobody can tell which
 * database they are about.
 */
export function describeAudit(log: AuditLog, names?: ReadonlyMap<string, string>): Described {
  const d = log.details ?? {}
  const kind = KINDS[log.action]
  const category = kind?.category ?? 'changes'
  const failed = d.success === false || d.ok === false || d.valid === false
  let tone: Tone = kind?.tone ?? 'plain'
  if (failed && tone !== 'bad') tone = 'bad'

  let title = kind?.title ?? sentence(log.action)
  if (GENERIC.has(log.action)) title = `${title} ${noun(log.resource)}`
  if (log.action === 'TEST' && failed) title = `${title}, and it failed`
  if (log.action === 'MCP_CALL' && str(d.tool)) title = `An AI agent used ${str(d.tool)}`
  if (log.action === 'MONITOR_LEVEL') {
    // { monitor: 'LONG_QUERIES', from: 'OK', to: 'CRITICAL' }
    const what = str(d.monitor) ? `${sentence(String(d.monitor))} monitor` : 'A monitor'
    const to = String(d.to ?? '').toUpperCase()
    if (to === 'OK') { title = `${what} is back to normal`; tone = 'good' }
    else if (to === 'CRITICAL') { title = `${what} went critical`; tone = 'bad' }
    else if (to === 'WARNING') title = `${what} went to warning`
    else if (to === 'UNKNOWN') title = `${what} could not be checked`
    else title = `${what} changed level`
  }

  const connectionId = str(d.connectionId) ?? str(d.targetConnectionId)
  const subject = str(d.name) ?? str(d.connectionName) ?? (connectionId ? names?.get(connectionId) ?? null : null)
    ?? str(d.access) ?? str(d.fileName) ?? str(d.label) ?? str(d.email)

  const facts: string[] = []
  if (d.sizeBytes) facts.push(`${(Number(d.sizeBytes) / 1048576).toFixed(1)} MB`)
  if (str(d.storageType)) facts.push(`stored on ${String(d.storageType).toLowerCase()}`)
  if (d.deleted) facts.push(`${d.deleted} deleted`)
  if (d.percent) facts.push(`${d.percent}% full`)
  if (d.attempts) facts.push(`${d.attempts} attempts`)
  if (d.minutes) facts.push(`for ${d.minutes} min`)
  if (str(d.targetDatabase)) facts.push(`into ${str(d.targetDatabase)}`)
  if (d.ageHours && d.expectedHours) facts.push(`last backup ${d.ageHours}h ago, expected every ${d.expectedHours}h`)
  if (d.latencyMs) facts.push(`answered in ${d.latencyMs} ms`)
  if (d.tables && d.rows) facts.push(`${d.tables} tables, ${Number(d.rows).toLocaleString()} rows`)
  if (d.ms !== undefined && d.ms !== null) facts.push(`took ${d.ms} ms`)
  if (d.scopes) facts.push(`scopes: ${Array.isArray(d.scopes) ? d.scopes.join(', ') : String(d.scopes)}`)
  if (d.valid === false) facts.push('checksum does not match')

  const isAgent = log.action === 'MCP_CALL' || log.action === 'MCP_DB_CALL'
  const actor: Described['actor'] = isAgent ? 'agent' : log.ipAddress ? 'you' : 'automatic'
  const actorLabel = actor === 'agent'
    ? (str(d.key) ? `AI agent · ${str(d.key)}` : 'AI agent')
    // A sign-in that did not get through proves nothing about who was typing
    : actor === 'you' ? (UNPROVEN.test(log.action) ? `Someone at ${log.ipAddress}` : 'You') : 'DbBackup, on its own'

  return { title, subject, facts, error: str(d.error), tone, category, actor, actorLabel }
}

/** Details worth showing when a row is opened: everything, in the order stored, with long values kept whole */
export function rawDetails(log: AuditLog): [string, string][] {
  return Object.entries(log.details ?? {})
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => [k.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ').toLowerCase(), typeof v === 'object' ? JSON.stringify(v) : String(v)])
}
