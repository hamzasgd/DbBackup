import { RedisEngine } from '../../engines/nosql.engine';
import type { ConnectionConfig } from '../../engines/base.engine';
import type { MonitorKind } from '../registry';
import { counterDelta } from '../evaluate';
import { STATEMENT_TIMEOUT_MS, pct, toNum, type PrevDetails, type Readings } from './types';

/** Turn Redis INFO fields into readings. Pure, for tests. */
export function redisReadings(info: Record<string, string>, kinds: MonitorKind[], prev: PrevDetails = {}): Readings {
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
  if (kinds.includes('REDIS_MEMORY')) {
    const used = toNum(info.used_memory);
    const max = toNum(info.maxmemory);
    const evictedTotal = toNum(info.evicted_keys) ?? 0;
    const evicted = counterDelta(toNum(prev.REDIS_MEMORY?.evictedTotal), evictedTotal);
    if (used === null) out.set('REDIS_MEMORY', { value: null, error: 'Redis did not report used_memory' });
    else if (!max) out.set('REDIS_MEMORY', { value: null, notApplicable: true, detail: { used, evictedTotal } });
    else {
      out.set('REDIS_MEMORY', {
        value: pct(used, max),
        floor: evicted > 0 ? 'WARNING' : undefined,
        detail: { used, max, policy: info.maxmemory_policy, evicted, evictedTotal },
      });
    }
  }
  return out;
}

export async function collectRedis(config: ConnectionConfig, kinds: MonitorKind[], prev: PrevDetails = {}): Promise<Readings> {
  // maxclients is in INFO clients on Redis 7+; older servers only answer CONFIG GET
  const sections = ['clients', 'stats', ...(kinds.includes('REDIS_MEMORY') ? ['memory'] : [])];
  const { info, pings } = await new RedisEngine(config).stats(sections, ['maxclients'], kinds.includes('LATENCY') ? 3 : 0, STATEMENT_TIMEOUT_MS);
  const out = redisReadings(info, kinds, prev);
  if (pings.length) out.set('LATENCY', { value: [...pings].sort((a, b) => a - b)[pings.length >> 1], detail: { checks: pings } });
  return out;
}
