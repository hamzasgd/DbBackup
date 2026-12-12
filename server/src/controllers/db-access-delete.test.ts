import { describe, it, expect, beforeEach, vi } from 'vitest';

const findFirst = vi.fn();
const update = vi.fn(async () => ({}));
const del = vi.fn(async () => ({}));
const closeAccessSessions = vi.fn(() => 1);
const dropBackendUser = vi.fn();
const logAuditReq = vi.fn(async () => undefined);
vi.mock('../config/database', () => ({
  prisma: {
    dbAccess: {
      findFirst: (...a: unknown[]) => findFirst(...a),
      update: (...a: unknown[]) => (update as (...x: unknown[]) => unknown)(...a),
      delete: (...a: unknown[]) => (del as (...x: unknown[]) => unknown)(...a),
    },
  },
}));
vi.mock('../services/audit.service', () => ({ logAuditReq: (...a: unknown[]) => (logAuditReq as (...x: unknown[]) => unknown)(...a) }));
vi.mock('../services/engines/connection-config', () => ({ toEngineConfig: vi.fn(async () => ({ type: 'MYSQL' })) }));
vi.mock('../services/db-gateway/gateway.service', () => ({
  activeSessionCount: () => 0,
  closeAccessSessions: (...a: unknown[]) => (closeAccessSessions as (...x: unknown[]) => unknown)(...a),
  closeGatewaySession: vi.fn(), gatewayConfig: vi.fn(), gatewayTrust: vi.fn(), getGatewayStatus: vi.fn(),
  mcpAccessPool: { drop: vi.fn() }, syncBackendUser: vi.fn(),
}));
vi.mock('../services/db-gateway/provision', async (orig) => ({
  ...(await orig<typeof import('../services/db-gateway/provision')>()),
  dropBackendUser: (...a: unknown[]) => dropBackendUser(...a),
}));

import { deleteAccess } from './db-access.controller';
import type { AuthRequest } from '../middleware/auth.middleware';
import { AppError } from '../middleware/errorHandler';
import { ProvisionError } from '../services/db-gateway/provision';

const access = { id: 'acc-1', name: 'Waqas', username: 'waqas', userId: 'u1', backendUser: 'dbb_abc', backendHost: '10.0.0.5', connection: { id: 'c1' } };

async function run(query: Record<string, string> = {}) {
  const req = { params: { id: 'acc-1' }, query, user: { userId: 'u1' } } as unknown as AuthRequest;
  const json = vi.fn();
  const next = vi.fn();
  await deleteAccess(req, { json } as never, next);
  return { json, next, error: next.mock.calls[0]?.[0] as AppError | undefined };
}

/** Unit: DELETE /api/db-access/:id, with the database and the gateway stood in for */
describe('deleteAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findFirst.mockResolvedValue(access);
    dropBackendUser.mockResolvedValue(undefined);
  });

  it('turns the access off, ends its sessions, drops its database user, then deletes it (sessions and log cascade)', async () => {
    const { json, next } = await run();
    expect(next).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'acc-1', userId: 'u1' } }));
    expect(update).toHaveBeenCalledWith({ where: { id: 'acc-1' }, data: { enabled: false } });
    expect(closeAccessSessions).toHaveBeenCalledWith('acc-1', expect.any(String));
    expect(dropBackendUser).toHaveBeenCalledWith({ type: 'MYSQL' }, 'dbb_abc', '10.0.0.5');
    expect(del).toHaveBeenCalledWith({ where: { id: 'acc-1' } });
    expect(json).toHaveBeenCalledWith({ success: true, data: { warning: null } });
    // In that order: nobody gets back in between
    const order = [update, closeAccessSessions, dropBackendUser, del].map((f) => f.mock.invocationCallOrder[0]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('answers 502 and keeps the access (turned off) when the database user cannot be dropped, e.g. it timed out', async () => {
    dropBackendUser.mockRejectedValue(new ProvisionError('the database did not finish dropping it within 45 seconds'));
    const { json, error } = await run();
    expect(json).not.toHaveBeenCalled();
    expect(error?.statusCode).toBe(502);
    expect(error?.message).toMatch(/dbb_abc@10\.0\.0\.5 could not be removed: the database did not finish/);
    expect(update).toHaveBeenCalledWith({ where: { id: 'acc-1' }, data: { enabled: false } });
    expect(del).not.toHaveBeenCalled();
  });

  it('removes it anyway with force, and says which user to drop by hand', async () => {
    dropBackendUser.mockRejectedValue(new ProvisionError('connect ETIMEDOUT'));
    const { json, next } = await run({ force: 'true' });
    expect(next).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalledWith({ where: { id: 'acc-1' } });
    expect(json.mock.calls[0][0].data.warning).toMatch(/Remove the database user dbb_abc@10\.0\.0\.5 yourself/);
  });

  it('answers 404 for an access that is not there or not the caller’s', async () => {
    findFirst.mockResolvedValue(null);
    const { error } = await run();
    expect(error?.statusCode).toBe(404);
    expect(dropBackendUser).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });
});
