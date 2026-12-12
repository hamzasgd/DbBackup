import net from 'net';
import { MongoClient, type MongoClientOptions } from 'mongodb';
import type { ConnectionConfig } from '../../engines/base.engine';
import { mongoDriverTlsOptions } from '../../engines/tls';
import { SSHTunnel } from '../../ssh.service';
import type { MonitorKind } from '../registry';
import { CONNECT_TIMEOUT_MS, STATEMENT_TIMEOUT_MS, pct, roundTrip, toNum, type Readings } from './types';

/** Changed data not yet written above this share of the cache: MongoDB makes queries help write it out */
export const MONGO_DIRTY_WARN_PCT = 20;

/** The parts of serverStatus the monitors read */
export interface MongoStatus {
  connections?: { current?: unknown; available?: unknown; active?: unknown };
  wiredTiger?: { cache?: Record<string, unknown> };
}

/** Turn serverStatus into readings. Pure, for tests. */
export function mongoReadings(status: MongoStatus, kinds: MonitorKind[]): Readings {
  const out: Readings = new Map();
  if (kinds.includes('CONNECTIONS')) {
    const current = toNum(status.connections?.current);
    const available = toNum(status.connections?.available);
    if (current === null || available === null) {
      out.set('CONNECTIONS', { value: null, error: 'MongoDB did not report its connections' });
    } else {
      const connected = Math.max(0, current - 1); // less the collector's own
      const max = current + available;
      out.set('CONNECTIONS', { value: pct(connected, max), detail: { connected, max, active: toNum(status.connections?.active) } });
    }
  }
  if (kinds.includes('MONGO_CACHE')) {
    const cache = status.wiredTiger?.cache;
    const used = toNum(cache?.['bytes currently in the cache']);
    const max = toNum(cache?.['maximum bytes configured']);
    if (!cache || used === null || !max) {
      out.set('MONGO_CACHE', { value: null, notApplicable: true }); // not WiredTiger (in-memory engine)
    } else {
      const dirty = toNum(cache['tracked dirty bytes in the cache']) ?? 0;
      const dirtyPercent = pct(dirty, max);
      out.set('MONGO_CACHE', {
        value: pct(used, max),
        floor: dirtyPercent >= MONGO_DIRTY_WARN_PCT ? 'WARNING' : undefined,
        detail: { used, max, dirty, dirtyPercent },
      });
    }
  }
  return out;
}

/** Read the MongoDB monitors with one short driver session (through the SSH tunnel and TLS of the connection) */
export async function collectMongo(config: ConnectionConfig, kinds: MonitorKind[]): Promise<Readings> {
  let tunnel: SSHTunnel | null = null;
  let client: MongoClient | null = null;
  try {
    let host = config.host;
    let port = config.port;
    if (config.sshEnabled) {
      tunnel = new SSHTunnel(config);
      port = await tunnel.connect();
      host = '127.0.0.1';
    }
    const options: MongoClientOptions = {
      directConnection: true,
      appName: 'DbBackup monitors',
      maxPoolSize: 1,
      serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS,
      connectTimeoutMS: CONNECT_TIMEOUT_MS,
      socketTimeoutMS: STATEMENT_TIMEOUT_MS * 2,
      // Same as mongodump: the user is in the admin database
      ...(config.username ? { auth: { username: config.username, password: config.password ?? '' }, authSource: 'admin' } : {}),
      ...(mongoDriverTlsOptions(config) as MongoClientOptions | undefined),
    };
    client = new MongoClient(`mongodb://${net.isIPv6(host) ? `[${host}]` : host}:${port}/`, options);
    await client.connect();
    const admin = client.db('admin');
    const latency = kinds.includes('LATENCY') ? await roundTrip(() => admin.command({ ping: 1 }, { timeoutMS: STATEMENT_TIMEOUT_MS })) : null;
    const status = await admin.command({ serverStatus: 1, locks: 0, metrics: 0, repl: 0 }, { timeoutMS: STATEMENT_TIMEOUT_MS });
    const out = mongoReadings(status as MongoStatus, kinds);
    if (latency) out.set('LATENCY', latency);
    return out;
  } finally {
    await client?.close().catch(() => undefined);
    tunnel?.close();
  }
}
