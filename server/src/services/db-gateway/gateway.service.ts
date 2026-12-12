import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import tls from 'tls';
import { prisma } from '../../config/database';
import { recordLoginFailure, flushLoginFailures } from './login-failures';
import { logger } from '../../config/logger';
import { decrypt, encrypt } from '../crypto.service';
import { toEngineConfig } from '../engines/connection-config';
import { nodeTlsOptions } from '../engines/tls';
import type { ConnectionConfig } from '../engines/base.engine';
import { SSHTunnel } from '../ssh.service';
import { sanitizeForLog } from '../../utils/sanitize';
import { AccessUnavailable, DEFAULT_ADVERTISED_VERSION, BackendTarget, GatewayAccount, GatewayServer, InternalLogin, QueryKind, QueryResult } from './server';
import type { Duplex } from 'stream';
import { McpAccessPool } from './mcp-access.service';
import { logText } from './protocol';
import type { Prisma } from '@prisma/client';
import { BackendState, onlyReads, setBackendState, wantedBackendState, WRITE_PRIVILEGES } from './provision';

/**
 * Settings (server/.env):
 *   DB_GATEWAY_PORT          port the gateway listens on; unset = gateway off
 *   DB_GATEWAY_BIND          address to listen on (default 0.0.0.0)
 *   DB_GATEWAY_PUBLIC_HOST   host name people connect to (shown in the app)
 *   DB_GATEWAY_TLS_CERT      certificate (PEM, full chain), e.g. the site's Let's Encrypt fullchain.pem
 *   DB_GATEWAY_TLS_KEY       its private key
 *   DB_GATEWAY_REQUIRE_TLS   "false" allows unencrypted clients (only for a private network)
 *   DB_GATEWAY_LOG_DAYS      days to keep the query log (default 30)
 *   DB_GATEWAY_LOG_MAX_MB    the most the query log takes up (default 1000); past it the oldest statements go. 0: no limit
 *   DB_GATEWAY_MAX_CONNECTIONS  the most connections at once, logged in or not (default 500)
 *   DB_GATEWAY_TRUST_PRIVATE_NETWORK  "true": the network between DbBackup and its databases is private, so the
 *                                       password may go to a database that is not vouched for (no SSL CA, no SSH
 *                                       tunnel). Off, such logins are refused.
 *   DB_GATEWAY_ADVERTISED_VERSION       the version every client is greeted with (default 8.0.40). Never the
 *                                       database's own: clients would get it before they log in
 */
export interface GatewayConfig {
  port: number | null;
  bind: string;
  publicHost: string | null;
  certFile: string | null;
  keyFile: string | null;
  requireTls: boolean;
  logDays: number;
  logMaxBytes: number;
  maxConnections: number;
  trustNetwork: boolean;
  advertisedVersion: string;
}

/** The query log's size limit unless set (DB_GATEWAY_LOG_MAX_MB) */
const DEFAULT_LOG_MAX_MB = 1000;

function logMaxBytes(env: NodeJS.ProcessEnv): number {
  const raw = env.DB_GATEWAY_LOG_MAX_MB?.trim();
  if (raw === '0') return 0;
  const mb = Math.floor(Number(raw));
  return Number.isFinite(mb) && mb > 0 ? Math.min(mb, 1_048_576) * 1024 * 1024 : DEFAULT_LOG_MAX_MB * 1024 * 1024;
}

export function gatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const port = Number(env.DB_GATEWAY_PORT);
  let publicHost = env.DB_GATEWAY_PUBLIC_HOST?.trim() || null;
  if (!publicHost && env.FRONTEND_URL) {
    try { publicHost = new URL(env.FRONTEND_URL).hostname; } catch { /* not a URL */ }
  }
  return {
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : null,
    bind: env.DB_GATEWAY_BIND?.trim() || '0.0.0.0',
    publicHost,
    certFile: env.DB_GATEWAY_TLS_CERT?.trim() || null,
    keyFile: env.DB_GATEWAY_TLS_KEY?.trim() || null,
    requireTls: env.DB_GATEWAY_REQUIRE_TLS !== 'false',
    logDays: Math.max(1, Number(env.DB_GATEWAY_LOG_DAYS) || 30),
    logMaxBytes: logMaxBytes(env),
    // The gateway shares its process with the rest of DbBackup, so this stays well below a usual file descriptor limit
    maxConnections: Math.min(5000, Math.max(1, Math.floor(Number(env.DB_GATEWAY_MAX_CONNECTIONS)) || 500)),
    trustNetwork: env.DB_GATEWAY_TRUST_PRIVATE_NETWORK === 'true',
    advertisedVersion: env.DB_GATEWAY_ADVERTISED_VERSION?.trim().slice(0, 64) || DEFAULT_ADVERTISED_VERSION,
  };
}

export interface GatewayStatus {
  running: boolean;
  port: number | null;
  publicHost: string | null;
  requireTls: boolean;
  tls: { configured: boolean; subject: string | null; validTo: string | null; error: string | null };
  /** Why it is not running, or what needs attention */
  problem: string | null;
}

// ── TLS certificate, read again when the files change (renewals)

let tlsState: {
  context: tls.SecureContext; mtime: number; subject: string; validTo: string;
  /** The server certificate, to check the host name clients are told to use */
  leaf: crypto.X509Certificate;
  /** The root the chain ends at, as PEM: what a client needs to verify the gateway (null: none found) */
  caPem: string | null;
} | null = null;

/**
 * The root a certificate chain ends at: its own last certificate when that one is self-signed, or else the
 * public root (Node's bundled Mozilla list) that issued it, as for Let's Encrypt, whose fullchain.pem stops
 * at the intermediate. MySQL clients verify only with a CA file they are given (`--ssl-ca`), never with the
 * system's list, so this is what they are offered to download.
 */
export function chainRoot(chainPem: string): string | null {
  const pems = chainPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (pems.length === 0) return null;
  const last = new crypto.X509Certificate(pems[pems.length - 1]);
  if (last.checkIssued(last) && last.verify(last.publicKey)) return `${pems[pems.length - 1]}\n`;
  for (const pem of tls.rootCertificates) {
    const root = new crypto.X509Certificate(pem);
    if (last.checkIssued(root) && last.verify(root.publicKey)) return `${pem}\n`;
  }
  return null;
}
let tlsError: string | null = null;

function loadTls(cfg: GatewayConfig): tls.SecureContext | null {
  if (!cfg.certFile || !cfg.keyFile) {
    tlsState = null;
    tlsError = null;
    return null;
  }
  try {
    const mtime = Math.max(fs.statSync(cfg.certFile).mtimeMs, fs.statSync(cfg.keyFile).mtimeMs);
    if (tlsState && tlsState.mtime === mtime) return tlsState.context;
    const cert = fs.readFileSync(cfg.certFile);
    const key = fs.readFileSync(cfg.keyFile);
    const x509 = new crypto.X509Certificate(cert);
    tlsState = {
      context: tls.createSecureContext({ cert, key, minVersion: 'TLSv1.2' }),
      mtime,
      subject: x509.subject.replace(/\n/g, ', '),
      validTo: new Date(x509.validTo).toISOString(),
      leaf: x509,
      caPem: chainRoot(cert.toString('utf8')),
    };
    tlsError = null;
    logger.info(`DB gateway: TLS certificate loaded (${sanitizeForLog(tlsState.subject)}, valid until ${tlsState.validTo})`);
    return tlsState.context;
  } catch (e) {
    const next = `Could not read the TLS certificate or key: ${(e as Error).message}`;
    // Once per reason, not once per connection
    if (next !== tlsError) logger.warn(`DB gateway: ${next}`);
    tlsError = next;
    // Keep using the last good certificate while a renewal is half written
    return tlsState?.context ?? null;
  }
}

// ── SSH tunnels, shared by the sessions to one connection

interface TunnelEntry { tunnel: SSHTunnel; port: number; refs: number; timer: NodeJS.Timeout | null; dead: boolean }
const tunnels = new Map<string, Promise<TunnelEntry>>();
const TUNNEL_IDLE_MS = 5 * 60_000;

async function acquireTunnel(key: string, config: ConnectionConfig): Promise<TunnelEntry> {
  let pending = tunnels.get(key);
  if (pending) {
    const e = await pending.catch(() => null);
    if (e && !e.dead) {
      e.refs++;
      if (e.timer) { clearTimeout(e.timer); e.timer = null; }
      return e;
    }
    tunnels.delete(key);
  }
  pending = (async () => {
    const tunnel = new SSHTunnel({ ...config });
    const port = await tunnel.connect();
    const entry: TunnelEntry = { tunnel, port, refs: 0, timer: null, dead: false };
    tunnel.onClose(() => { entry.dead = true; tunnels.delete(key); });
    return entry;
  })();
  tunnels.set(key, pending);
  try {
    const e = await pending;
    e.refs++;
    return e;
  } catch (err) {
    tunnels.delete(key);
    throw err;
  }
}

function releaseTunnel(key: string, e: TunnelEntry): void {
  e.refs--;
  if (e.refs > 0 || e.dead) return;
  e.timer = setTimeout(() => {
    if (e.refs > 0) return;
    e.dead = true;
    tunnels.delete(key);
    e.tunnel.close();
  }, TUNNEL_IDLE_MS);
  e.timer.unref();
}

function connectTcp(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, host);
    const t = setTimeout(() => { s.destroy(); reject(new Error(`no answer from ${host}:${port}`)); }, 15_000);
    s.once('connect', () => { clearTimeout(t); resolve(s); });
    s.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

// ── Query log, written in batches

interface LoggedQuery {
  id: string; sessionId: string; kind: string; sql: string; at: Date;
  status?: string; errorCode?: number; error?: string;
}
let pendingQueries: LoggedQuery[] = [];
/** How the database answered, by logged statement, until written */
let pendingResults = new Map<string, QueryResult>();
let flushTimer: NodeJS.Timeout | null = null;
/** One write at a time: an answer is written after the statement it belongs to */
let flushing: Promise<void> = Promise.resolve();

function scheduleFlush(): void {
  if (pendingQueries.length >= 500) void flushQueries();
  else if (!flushTimer) flushTimer = setTimeout(() => void flushQueries(), 2000);
}

const resultFields = (r: QueryResult) => r.status === 'ERROR'
  ? { status: 'ERROR', errorCode: r.code, error: r.message.slice(0, 2000) }
  : { status: 'OK' };

function flushQueries(): Promise<void> {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  const batch = pendingQueries;
  const results = pendingResults;
  pendingQueries = [];
  pendingResults = new Map();
  flushing = flushing.then(() => writeQueries(batch, results));
  return flushing;
}

async function writeQueries(batch: LoggedQuery[], results: Map<string, QueryResult>): Promise<void> {
  // Answers that came before the statement was written go in with it
  for (const q of batch) {
    const r = results.get(q.id);
    if (r) {
      Object.assign(q, resultFields(r));
      results.delete(q.id);
    }
  }
  try {
    if (batch.length) await prisma.dbAccessQuery.createMany({ data: batch });
  } catch (e) {
    logger.warn(`DB gateway: could not save ${batch.length} logged queries: ${(e as Error).message}`);
  }
  if (!results.size) return;
  // The rest belong to statements written before: every OK in one statement, errors one by one (they are few)
  const ok: string[] = [];
  const errors: [string, QueryResult][] = [];
  for (const [id, r] of results) (r.status === 'OK' ? ok.push(id) : errors.push([id, r]));
  try {
    if (ok.length) await prisma.dbAccessQuery.updateMany({ where: { id: { in: ok } }, data: { status: 'OK' } });
    for (const [id, r] of errors) await prisma.dbAccessQuery.updateMany({ where: { id }, data: resultFields(r) });
  } catch (e) {
    logger.warn(`DB gateway: could not save how the database answered ${results.size} logged queries: ${(e as Error).message}`);
  }
}

// ── The gateway

let gateway: GatewayServer | null = null;
/** The settings the running gateway was started with */
let settings: GatewayConfig = gatewayConfig({});
let status: GatewayStatus = {
  running: false, port: null, publicHost: null, requireTls: true,
  tls: { configured: false, subject: null, validTo: null, error: null }, problem: 'not started',
};
let timers: NodeJS.Timeout[] = [];

function toAccount(a: {
  id: string; username: string; hashNative: string; hashSha2: string; enabled: boolean; expiresAt: Date | null;
  maxConnections: number; database: string; mcpOnly: boolean;
}): GatewayAccount {
  return {
    id: a.id, username: a.username, hashNative: a.hashNative, hashSha2: a.hashSha2, enabled: a.enabled,
    expiresAt: a.expiresAt, maxConnections: a.maxConnections, database: a.database, mcpOnly: a.mcpOnly,
  };
}

/** The access behind a login name. There is none for an owner who is suspended: the gateway is no way around that */
export async function findAccess(username: string): Promise<GatewayAccount | null> {
  const a = await prisma.dbAccess.findUnique({ where: { username }, include: { user: { select: { isActive: true } } } });
  return a && a.user.isActive ? toAccount(a) : null;
}

async function openBackend(account: GatewayAccount): Promise<BackendTarget> {
  const access = await prisma.dbAccess.findUnique({
    where: { id: account.id }, include: { connection: true, user: { select: { isActive: true } } },
  });
  // Read again here: the access, its password or its owner may have changed since the login check a moment ago
  if (!access) throw new AccessUnavailable('The access was removed');
  if (!access.user.isActive) throw new AccessUnavailable('The account that gave this access was suspended');
  if (!access.enabled) throw new AccessUnavailable(`Access for '${access.username}' is turned off`);
  if (access.expiresAt && access.expiresAt.getTime() <= Date.now()) throw new AccessUnavailable(`Access for '${access.username}' has expired`);
  if (access.hashNative !== account.hashNative || access.hashSha2 !== account.hashSha2) throw new AccessUnavailable('The password was changed');
  // Write rights hold only where nothing else writes. Protection or a live sync turned on since pauses them
  if (!onlyReads(access.privileges)) {
    if (access.connection.writeProtected) throw new AccessUnavailable('Write access is paused: the connection is write-protected now');
    const live = await prisma.liveSync.findFirst({ where: { targetConnectionId: access.connection.id, enabled: true }, select: { id: true } });
    if (live) throw new AccessUnavailable('Write access is paused: the connection receives a live sync now');
  }
  const config = await toEngineConfig(access.connection);
  const password = decrypt(access.backendPassword);
  const tlsOptions = config.sslEnabled ? (nodeTlsOptions(config, 'pg') as tls.ConnectionOptions) : undefined;
  const extra = {
    user: access.backendUser, password, tls: tlsOptions, trustNetwork: settings.trustNetwork,
    // Vouched for by the tunnel's host key, or by a certificate checked against the connection's CA
    protected: !!config.sshEnabled || (config.sslEnabled && !!config.sslCa),
  };
  if (config.sshEnabled) {
    const key = `${access.connection.id}:${access.connection.updatedAt.getTime()}`;
    const entry = await acquireTunnel(key, config);
    let released = false;
    const release = () => { if (!released) { released = true; releaseTunnel(key, entry); } };
    try {
      const socket = await connectTcp('127.0.0.1', entry.port);
      return { ...extra, socket, release };
    } catch (e) {
      release();
      throw e;
    }
  }
  const socket = await connectTcp(config.host, config.port);
  return { ...extra, socket, release: () => {} };
}

export async function startDbGateway(): Promise<void> {
  const cfg = gatewayConfig();
  const context = loadTls(cfg);
  status = {
    running: false,
    port: cfg.port,
    publicHost: cfg.publicHost,
    requireTls: cfg.requireTls,
    tls: { configured: !!context, subject: tlsState?.subject ?? null, validTo: tlsState?.validTo ?? null, error: tlsError },
    problem: null,
  };
  // Expiry, suspension, write protection and live syncs reach the database users behind accesses even with the
  // gateway off: what those users made (events, triggers) runs without it
  timers.push(setInterval(() => { void syncBackendUsers(); }, 30_000));
  timers[timers.length - 1].unref();
  void syncBackendUsers();
  if (!cfg.port) {
    status.problem = 'The gateway is off: set DB_GATEWAY_PORT (and DB_GATEWAY_TLS_CERT / DB_GATEWAY_TLS_KEY) in server/.env and restart DbBackup.';
    return;
  }
  if (cfg.requireTls && !context) {
    status.problem = tlsError ?? 'The gateway needs a TLS certificate: set DB_GATEWAY_TLS_CERT and DB_GATEWAY_TLS_KEY in server/.env.';
    logger.warn(`DB gateway not started: ${status.problem}`);
    return;
  }

  // Sessions left open by a stop or crash
  await prisma.dbAccessSession.updateMany({ where: { endedAt: null }, data: { endedAt: new Date(), error: 'DbBackup restarted' } }).catch(() => {});

  settings = cfg;
  gateway = new GatewayServer({
    port: cfg.port,
    host: cfg.bind,
    requireTls: cfg.requireTls,
    maxConnections: cfg.maxConnections,
    advertisedVersion: cfg.advertisedVersion,
    secureContext: () => loadTls(cfg),
    hooks: {
      findAccount: findAccess,
      openBackend,
      sessionStarted: async (info) => {
        const s = await prisma.dbAccessSession.create({
          data: { accessId: info.accountId, clientIp: info.clientIp, clientProgram: info.clientProgram?.slice(0, 200),
            clientAttrs: info.clientAttrs ?? undefined, source: info.source, serverVersion: info.serverVersion },
        });
        await prisma.dbAccess.update({ where: { id: info.accountId }, data: { lastUsedAt: new Date() } }).catch(() => {});
        return s.id;
      },
      query: (sessionId, _accountId, kind: QueryKind, sql) => {
        const id = crypto.randomUUID();
        pendingQueries.push({ id, sessionId, kind, sql: logText(sql), at: new Date() });
        scheduleFlush();
        return id;
      },
      queryResult: (_sessionId, ref, result) => {
        pendingResults.set(ref, result);
        scheduleFlush();
      },
      sessionEnded: (sessionId, s) => {
        void flushQueries().then(() => prisma.dbAccessSession.update({
          where: { id: sessionId },
          data: { endedAt: new Date(), queries: s.queries, bytesIn: BigInt(s.bytesIn), bytesOut: BigInt(s.bytesOut), error: s.error },
        })).catch(() => {});
      },
      loginFailed: (username, ip, reason) => {
        logger.warn(`DB gateway: login refused for ${sanitizeForLog(username).slice(0, 64)} from ${ip} (${reason})`);
        recordLoginFailure(username, ip, reason);
      },
      // For the operator: the client was given the reference only
      internalError: (what, error) => logger.error(`DB gateway: ${what}`, error),
    },
  });
  try {
    await gateway.start();
  } catch (e) {
    gateway = null;
    status.problem = `The gateway could not listen on port ${cfg.port}: ${(e as Error).message}`;
    logger.error(`DB gateway: ${status.problem}`);
    return;
  }
  status.running = true;
  logger.info(`🔌 DB gateway listening on ${cfg.bind}:${cfg.port}${cfg.requireTls ? ' (TLS required)' : ''}`);

  // End sessions whose access ran out; keep the log to its length and to its size
  const sweep = setInterval(() => { void sweepSessions().catch(() => {}); }, 30_000);
  const prune = setInterval(() => void pruneLog(cfg.logDays, cfg.logMaxBytes), 3600_000);
  sweep.unref();
  prune.unref();
  timers.push(sweep, prune);
  void pruneLog(cfg.logDays, cfg.logMaxBytes);
}

/**
 * Of these accesses, the ones a session may still run on. Not: turned off, expired, removed, owned by a
 * suspended account, or holding write rights while the connection is write-protected or receives a live sync.
 */
export async function usableAccesses(ids: string[]): Promise<Set<string>> {
  return new Set((await prisma.dbAccess.findMany({
    where: {
      id: { in: ids }, enabled: true, user: { isActive: true },
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      AND: [{
        OR: [
          { NOT: { privileges: { hasSome: WRITE_PRIVILEGES } } },
          { connection: { writeProtected: false, liveSyncsAsTarget: { none: { enabled: true } } } },
        ],
      }],
    },
    select: { id: true },
  })).map((a) => a.id));
}

/** Ends the sessions of accesses that can no longer be used, also when that did not go through the page */
async function sweepSessions(): Promise<void> {
  const open = gateway?.openAccounts() ?? [];
  if (!open.length) return;
  const usable = await usableAccesses(open);
  for (const id of open) {
    if (!usable.has(id)) gateway?.closeAccount(id, 'The access was turned off, expired or removed, or its write rights are paused');
  }
}

// ── The database users behind accesses

/** One change at a time per access: the page, the sweep and a suspension may reach the same one together */
const accessLocks = new Map<string, Promise<unknown>>();

export function withAccessLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const run = (accessLocks.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  accessLocks.set(id, tail);
  void tail.then(() => { if (accessLocks.get(id) === tail) accessLocks.delete(id); });
  return run;
}

const accessForSync = {
  connection: { include: { liveSyncsAsTarget: { where: { enabled: true }, select: { id: true } } } },
  user: { select: { isActive: true } },
} satisfies Prisma.DbAccessInclude;

/** When an access whose database user could not be changed is tried again */
const retryAt = new Map<string, number>();
const RETRY_MS = 5 * 60_000;

/**
 * Put the database user behind an access in `state` (when it is not already), and store what that changed. Going
 * back to ACTIVE it gets a new password, as does one DbBackup has not set up yet: one the person may have set
 * stops working. `force`: also when it is already in that state (its rights or password are to be set again).
 * Throws when the database could not be changed; the access then stays as it was, for the sweep to try again.
 */
export async function syncBackendUser(id: string, opts: { force?: boolean; rotate?: boolean } = {}): Promise<{ triggers: string[] } | null> {
  return withAccessLock(id, async () => {
    // Read inside the lock: what an earlier change stored counts
    const a = await prisma.dbAccess.findUnique({ where: { id }, include: accessForSync });
    if (!a) return null;
    const want: BackendState = wantedBackendState(a);
    if (a.backendState === want && !opts.force && !opts.rotate) return null;
    const r = await setBackendState(
      await toEngineConfig(a.connection),
      { user: a.backendUser, host: a.backendHost },
      { database: a.database, tables: a.tables, privileges: a.privileges, maxConnections: a.maxConnections },
      want,
      { pausedEvents: a.pausedEvents, rotate: opts.rotate || (want === 'ACTIVE' && a.backendState !== 'ACTIVE') },
    );
    await prisma.dbAccess.update({
      where: { id },
      data: { backendState: want, pausedEvents: r.pausedEvents, ...(r.password ? { backendPassword: encrypt(r.password) } : {}) },
    });
    retryAt.delete(id);
    if (want !== 'ACTIVE') closeAccessSessions(id, 'The access was turned off, expired or removed, or its write rights are paused');
    return { triggers: r.triggers };
  });
}

let syncing = false;

/**
 * Bring the database users behind these accesses (all of them unless `where` says) to what their accesses allow
 * now. One that cannot be reached is tried again after a while.
 */
export async function syncBackendUsers(where: Prisma.DbAccessWhereInput = {}): Promise<void> {
  // The sweep does not overlap itself; a sync asked for (with `where`) always runs
  const sweep = Object.keys(where).length === 0;
  if (sweep && syncing) return;
  if (sweep) syncing = true;
  try {
    const list = await prisma.dbAccess.findMany({ where, include: accessForSync });
    for (const a of list) {
      if (a.backendState === wantedBackendState(a)) continue;
      if (sweep && (retryAt.get(a.id) ?? 0) > Date.now()) continue;
      try {
        await syncBackendUser(a.id);
      } catch (e) {
        retryAt.set(a.id, Date.now() + RETRY_MS);
        logger.warn(`DB gateway: could not update the database user ${sanitizeForLog(a.backendUser)} of access ${a.id}: ${(e as Error).message}`);
      }
    }
  } catch (e) {
    logger.warn(`DB gateway: could not check the database users behind accesses: ${(e as Error).message}`);
  } finally {
    if (sweep) syncing = false;
  }
}

/** About what the query log takes up: each statement's text and the rest of its row */
async function logBytes(): Promise<number> {
  const rows = await prisma.$queryRaw<{ bytes: bigint | null }[]>`
    SELECT COALESCE(SUM(octet_length(sql) + 200), 0)::bigint AS bytes FROM db_access_queries`;
  return Number(rows[0]?.bytes ?? 0);
}

/**
 * Past its size, the oldest statements of the query log go: a tenth of the rows at a time (at least 1, at most
 * 20,000). The newest stay, so that filling the log does not push what comes after out of it.
 */
async function shrinkLog(maxBytes: number): Promise<void> {
  for (let round = 0; round < 25; round++) {
    if (await logBytes() <= maxBytes) return;
    const count = await prisma.dbAccessQuery.count();
    if (!count) return;
    const batch = Math.min(20_000, Math.max(1, Math.floor(count / 10)));
    // The last row of the oldest `batch`
    const edge = await prisma.dbAccessQuery.findMany({ orderBy: [{ at: 'asc' }, { id: 'asc' }], skip: batch - 1, take: 1, select: { at: true, id: true } });
    if (!edge.length) return;
    const removed = await prisma.$executeRaw`
      DELETE FROM db_access_queries WHERE (at, id) <= (${edge[0].at}, ${edge[0].id})`;
    logger.warn(`DB gateway: the query log is over its limit of ${Math.round(maxBytes / 1024 / 1024)} MB; removed its oldest ${removed} statements`);
  }
}

/** Past `days`, the query log goes; past `maxBytes`, its oldest statements go */
export async function pruneLog(days: number, maxBytes: number): Promise<void> {
  try {
    const before = new Date(Date.now() - days * 86_400_000);
    await prisma.dbAccessQuery.deleteMany({ where: { at: { lt: before } } });
    await prisma.dbGatewayLoginFailure.deleteMany({ where: { at: { lt: before } } });
    await prisma.dbAccessSession.deleteMany({ where: { endedAt: { lt: new Date(Date.now() - Math.max(days, 90) * 86_400_000) } } });
    if (maxBytes > 0) await shrinkLog(maxBytes);
  } catch (e) {
    logger.warn(`DB gateway: could not prune the query log: ${(e as Error).message}`);
  }
}

export async function stopDbGateway(): Promise<void> {
  for (const t of timers) clearInterval(t);
  timers = [];
  await gateway?.stop();
  gateway = null;
  await flushQueries();
  await flushLoginFailures();
  for (const [key, p] of tunnels) {
    tunnels.delete(key);
    p.then((e) => { e.dead = true; e.tunnel.close(); }).catch(() => {});
  }
}

export function getGatewayStatus(): GatewayStatus {
  if (status.tls.configured || tlsState) {
    status.tls = { configured: !!tlsState, subject: tlsState?.subject ?? null, validTo: tlsState?.validTo ?? null, error: tlsError };
  }
  return status;
}

/**
 * What a client needs to verify the gateway's certificate: the root to trust, and whether the host name
 * clients are told to use is one the certificate is for. Null when the gateway has no certificate.
 */
export function gatewayTrust(): { caPem: string | null; hostMatches: boolean } | null {
  const cfg = gatewayConfig();
  loadTls(cfg);
  if (!tlsState) return null;
  const host = getGatewayStatus().publicHost ?? cfg.publicHost;
  const hostMatches = !!host && (net.isIP(host) ? tlsState.leaf.checkIP(host) : tlsState.leaf.checkHost(host)) !== undefined;
  return { caPem: tlsState.caPem, hostMatches };
}

export function closeAccessSessions(accessId: string, reason: string): number {
  return gateway?.closeAccount(accessId, reason) ?? 0;
}

/** End the sessions of everything a user gave access to (the account was suspended) */
export async function closeUserAccessSessions(userId: string, reason: string): Promise<void> {
  const accesses = await prisma.dbAccess.findMany({ where: { userId }, select: { id: true } });
  for (const a of accesses) closeAccessSessions(a.id, reason);
  await syncBackendUsers({ userId });
}

/**
 * A connection into the gateway from inside DbBackup (the MCP endpoint), for a MySQL client to log in over as
 * the access with this login name. Null while the gateway is not running
 */
export function connectInternal(login: InternalLogin): Duplex | null {
  return gateway?.connectInternal(login) ?? null;
}

/** The MCP endpoint's connections into the gateway, one per access */
export const mcpAccessPool = new McpAccessPool((login) => connectInternal(login));

export function closeGatewaySession(sessionId: string, reason: string): boolean {
  return gateway?.closeSession(sessionId, reason) ?? false;
}

export function activeSessionCount(accessId: string): number {
  return gateway?.activeSessions(accessId) ?? 0;
}
