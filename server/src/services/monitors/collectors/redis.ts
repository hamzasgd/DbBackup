import { RedisEngine } from '../../engines/nosql.engine';
import type { ConnectionConfig } from '../../engines/base.engine';
import type { MonitorKind } from '../registry';
import { STATEMENT_TIMEOUT_MS, pct, toNum, type Readings } from './types';

/** Turn Redis INFO fields into readings. Pure, for tests. */
export function redisReadings(info: Record<string, string>, kinds: MonitorKind[]): Readings {
  const out: Readings = new Map();
  if (kinds.includes('CONNECTIONS')) {
    const clients = toNum(info.connected_clients);
    const max = toNum(info.maxclients);
    if (clients === null || max === null || max <= 0) {
      out.set('CONNECTIONS', { value: null, error: 'Redis did not report connected_clients and maxclients' });
    } else {
      const connected = Math.max(0, clients - 1); // less the collector's own client
      out.set('CONNECTIONS', {
        value: pct(connected, max),
        detail: { connected, max, blocked: toNum(info.blocked_clients), refusedTotal: toNum(info.rejected_connections) },
      });
    }
  }
  return out;
}

export async function collectRedis(config: ConnectionConfig, kinds: MonitorKind[]): Promise<Readings> {
  // maxclients is in INFO clients on Redis 7+; older servers only answer CONFIG GET
  const info = await new RedisEngine(config).info(['clients', 'stats'], ['maxclients'], STATEMENT_TIMEOUT_MS);
  return redisReadings(info, kinds);
}
