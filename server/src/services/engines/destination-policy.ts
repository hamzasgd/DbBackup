import dns from 'dns/promises';
import net from 'net';
import { prisma } from '../../config/database';
import type { ConnectionConfig } from './base.engine';
import { AppError } from '../../middleware/errorHandler';

/**
 * Where a connection may point. The install owner (the first account, which
 * registration locks after, or an ADMIN) may connect anywhere: backing up a
 * database on the same machine is the common case. Any other account may not
 * reach this server itself (loopback, link-local, unspecified addresses) or the
 * app's own Postgres and Redis (DATABASE_URL, REDIS_HOST/REDIS_PORT): with
 * them, a REDIS or POSTGRESQL connection would read or change the app's data.
 *
 * Names are resolved here. For a connection without SSL the config is then
 * pinned to the address that was checked, so a DNS answer that changes before
 * the tool connects cannot lead it elsewhere. With SSL the name is kept (the
 * certificate is checked against it), and the app's services do not speak TLS.
 */

export class DestinationRefusedError extends AppError {
  constructor(message: string) {
    super(message, 403, 'DESTINATION_REFUSED');
  }
}

const LOCAL = new net.BlockList();
LOCAL.addSubnet('127.0.0.0', 8, 'ipv4');
LOCAL.addSubnet('0.0.0.0', 8, 'ipv4');
LOCAL.addSubnet('169.254.0.0', 16, 'ipv4');
LOCAL.addAddress('::1', 'ipv6');
LOCAL.addAddress('::', 'ipv6');
LOCAL.addSubnet('fe80::', 10, 'ipv6');

/** The address as plain IPv4 when it is IPv4-mapped IPv6 (::ffff:127.0.0.1). */
function unmap(address: string): string {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return m ? m[1] : address;
}

function isLocal(address: string): boolean {
  const a = unmap(address);
  return LOCAL.check(a, net.isIPv6(a) ? 'ipv6' : 'ipv4');
}

async function resolve(host: string): Promise<string[]> {
  const literal = net.isIP(host) ? [host] : null;
  if (literal) return literal;
  const found = await dns.lookup(host, { all: true, verbatim: true });
  return found.map((r) => unmap(r.address));
}

interface AppService { name: string; address: string; port: number }
let services: { at: number; list: AppService[] } | null = null;
const SERVICES_TTL_MS = 60_000;

/** The addresses of the app's own Postgres and Redis. */
async function appServices(): Promise<AppService[]> {
  if (services && Date.now() - services.at < SERVICES_TTL_MS) return services.list;
  const wanted: Array<{ name: string; host: string; port: number }> = [];
  try {
    const db = new URL(process.env.DATABASE_URL ?? '');
    if (db.hostname) wanted.push({ name: 'database', host: db.hostname.replace(/^\[|\]$/g, ''), port: Number(db.port) || 5432 });
  } catch { /* not a URL: nothing to compare */ }
  wanted.push({ name: 'Redis', host: process.env.REDIS_HOST || 'localhost', port: Number(process.env.REDIS_PORT) || 6379 });
  const list: AppService[] = [];
  for (const w of wanted) {
    try {
      for (const address of await resolve(w.host)) list.push({ name: w.name, address, port: w.port });
    } catch { /* unresolvable here: nothing can connect to it either */ }
  }
  services = { at: Date.now(), list };
  return list;
}

/** The first account (registration locks after it) or an ADMIN. */
export async function isInstallOwner(userId: string): Promise<boolean> {
  if (!userId) return false;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  const first = await prisma.user.findFirst({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true } });
  return first?.id === userId;
}

/** Throws DestinationRefusedError when `host:port` may not be used by a non-owner; returns its addresses. */
export async function checkAddress(host: string, port: number, label: string): Promise<string[]> {
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    throw new DestinationRefusedError(`The ${label} "${host}" could not be resolved`);
  }
  if (addresses.length === 0) throw new DestinationRefusedError(`The ${label} "${host}" could not be resolved`);
  const own = await appServices();
  for (const a of addresses) {
    if (isLocal(a)) {
      throw new DestinationRefusedError(`The ${label} "${host}" is the DbBackup server itself (${a}); only the install owner may connect there`);
    }
    const service = own.find((s) => s.address === a && s.port === port);
    if (service) {
      throw new DestinationRefusedError(`The ${label} "${host}:${port}" is DbBackup's own ${service.name}; connections may not point at it`);
    }
  }
  return addresses;
}

/** The config to use for a connection owned by `userId`, or DestinationRefusedError. */
export async function vetDestination(config: ConnectionConfig, userId: string): Promise<ConnectionConfig> {
  if (await isInstallOwner(userId)) return config;
  if (config.sshEnabled) {
    // The database host is resolved by the SSH server; this server only connects to the SSH host
    await checkAddress(config.sshHost ?? '', config.sshPort ?? 22, 'SSH host');
    return config;
  }
  const addresses = await checkAddress(config.host, config.port, 'host');
  return config.sslEnabled ? config : { ...config, host: addresses[0] };
}

/** At save time: the same rule for plain values, so a refused destination is reported before it is stored. */
export async function assertDestinationAllowed(userId: string, d: {
  host: string; port: number; sshEnabled: boolean; sshHost?: string | null; sshPort?: number | null;
}): Promise<void> {
  if (await isInstallOwner(userId)) return;
  if (d.sshEnabled) await checkAddress(d.sshHost ?? '', d.sshPort ?? 22, 'SSH host');
  else await checkAddress(d.host, d.port, 'host');
}

/**
 * A connection may name an SSH key file on the DbBackup server instead of holding the key. That file is
 * the operator's, so only the install owner may point a connection at one: anyone else pastes their key.
 */
export async function assertKeyFileAllowed(userId: string, sshPrivateKeyPath: string | null | undefined): Promise<void> {
  if (!sshPrivateKeyPath) return;
  if (await isInstallOwner(userId)) return;
  throw new DestinationRefusedError('Only the install owner may use an SSH key file on the DbBackup server; paste the private key into the connection instead');
}

/** For tests: forget the cached app service addresses. */
export function resetDestinationPolicyCache(): void {
  services = null;
}
