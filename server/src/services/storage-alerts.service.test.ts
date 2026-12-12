import { describe, it, expect, beforeEach, vi } from 'vitest';

const getQuotaUsage = vi.fn();
const notify = vi.fn<(...a: unknown[]) => Promise<void>>(async () => undefined);
vi.mock('../config/database', () => ({ prisma: { backup: { aggregate: vi.fn(async () => ({ _sum: { fileSize: 0 } })) } } }));
vi.mock('./notification.service', () => ({ notify: (...a: unknown[]) => notify(...a) }));
vi.mock('./audit.service', () => ({ logAudit: vi.fn(async () => undefined) }));
vi.mock('./quota.service', () => ({ getQuotaUsage: (...a: unknown[]) => getQuotaUsage(...a) }));
vi.mock('./storage.service', () => ({ getStoragePath: () => '/tmp' }));
vi.mock('./gdrive.service', () => ({ getGdriveAccessToken: vi.fn(async () => { throw new Error('not configured'); }) }));
vi.mock('../config/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { runStorageChecks } from './storage-alerts.service';

const HOUR = 60 * 60 * 1000;
const usersChecked = () => getQuotaUsage.mock.calls.map(([u]) => u);

/** Unit: the hourly throttle is per user, not shared across the heartbeat worker's user loop */
describe('runStorageChecks throttle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    getQuotaUsage.mockReset();
    notify.mockClear();
    getQuotaUsage.mockResolvedValue({ usedBytes: 0n, quotaBytes: null, percent: null });
  });

  it('checks every user within the same hour', async () => {
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    await runStorageChecks('st-user-a');
    await runStorageChecks('st-user-b');
    expect(usersChecked()).toEqual(['st-user-a', 'st-user-b']);
  });

  it('still throttles the same user to once an hour', async () => {
    vi.setSystemTime(new Date('2026-02-01T00:00:00Z'));
    await runStorageChecks('st-user-c');
    vi.setSystemTime(new Date(Date.now() + 30 * 60 * 1000));
    await runStorageChecks('st-user-c');
    expect(usersChecked()).toEqual(['st-user-c']);

    vi.setSystemTime(new Date(Date.now() + HOUR));
    await runStorageChecks('st-user-c');
    expect(usersChecked()).toEqual(['st-user-c', 'st-user-c']);
  });
});
