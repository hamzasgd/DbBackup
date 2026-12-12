import { prisma } from '../../config/database';
import { logger } from '../../config/logger';

/**
 * Refused gateway logins, written in batches: a password-guessing run sends one attempt after another, and each
 * must not cost a database write of its own. What does not fit in the buffer until the next write is counted, not kept.
 */

const FLUSH_EVERY_MS = 10_000;
const MAX_BUFFER = 1000;

interface Pending { at: Date; username: string; clientIp: string; reason: string }

let buffer: Pending[] = [];
let dropped = 0;
let timer: NodeJS.Timeout | null = null;

export function recordLoginFailure(username: string, clientIp: string, reason: string): void {
  if (buffer.length >= MAX_BUFFER) {
    dropped++;
    return;
  }
  buffer.push({ at: new Date(), username: username.slice(0, 33), clientIp: clientIp.slice(0, 64), reason: reason.slice(0, 32) });
  if (!timer) {
    timer = setTimeout(() => { void flushLoginFailures(); }, FLUSH_EVERY_MS);
    timer.unref();
  }
}

/** Write what is waiting, each with the access its name belongs to */
export async function flushLoginFailures(): Promise<number> {
  if (timer) clearTimeout(timer);
  timer = null;
  const rows = buffer;
  const lost = dropped;
  buffer = [];
  dropped = 0;
  if (lost) logger.warn(`DB gateway: ${lost} refused logins were not recorded (more than ${MAX_BUFFER} in ${FLUSH_EVERY_MS / 1000} s)`);
  if (!rows.length) return 0;
  try {
    const names = [...new Set(rows.map((r) => r.username))];
    const accesses = await prisma.dbAccess.findMany({
      where: { username: { in: names } },
      select: { id: true, username: true, connectionId: true, userId: true },
    });
    const byName = new Map(accesses.map((a) => [a.username, a]));
    await prisma.dbGatewayLoginFailure.createMany({
      data: rows.map((r) => {
        const a = byName.get(r.username);
        return { ...r, accessId: a?.id ?? null, connectionId: a?.connectionId ?? null, userId: a?.userId ?? null };
      }),
    });
    return rows.length;
  } catch (e) {
    logger.warn(`DB gateway: could not record refused logins: ${(e as Error).message}`);
    return 0;
  }
}
