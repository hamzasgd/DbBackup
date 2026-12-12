import { describe, it, expect, beforeEach, vi } from 'vitest';

const findMany = vi.fn();
const findFirst = vi.fn();
const notify = vi.fn<(...a: unknown[]) => Promise<void>>(async () => undefined);
vi.mock('../config/database', () => ({
  prisma: {
    connection: { findMany: (...a: unknown[]) => findMany(...a) },
    backup: { findFirst: (...a: unknown[]) => findFirst(...a) },
  },
}));
vi.mock('./notification.service', () => ({ notify: (...a: unknown[]) => notify(...a) }));
vi.mock('./audit.service', () => ({ logAudit: vi.fn(async () => undefined) }));
vi.mock('../config/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { runBackupWatchdog } from './backup-watchdog.service';

const HOUR = 60 * 60 * 1000;
const usersChecked = () => findMany.mock.calls.map(([arg]) => (arg as { where: { userId: string } }).where.userId);

/** Unit: the hourly throttle is per user, not shared across the heartbeat worker's user loop */
describe('runBackupWatchdog throttle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    findMany.mockReset();
    findFirst.mockReset();
    notify.mockClear();
    findMany.mockResolvedValue([]);
  });

  it('checks every user within the same hour', async () => {
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    await runBackupWatchdog('wd-user-a');
    await runBackupWatchdog('wd-user-b');
    expect(usersChecked()).toEqual(['wd-user-a', 'wd-user-b']);
  });

  it('still throttles the same user to once an hour', async () => {
    vi.setSystemTime(new Date('2026-02-01T00:00:00Z'));
    await runBackupWatchdog('wd-user-c');
    vi.setSystemTime(new Date(Date.now() + 30 * 60 * 1000));
    await runBackupWatchdog('wd-user-c');
    expect(usersChecked()).toEqual(['wd-user-c']);

    vi.setSystemTime(new Date(Date.now() + HOUR));
    await runBackupWatchdog('wd-user-c');
    expect(usersChecked()).toEqual(['wd-user-c', 'wd-user-c']);
  });

  it('alerts a stale connection for each user', async () => {
    vi.setSystemTime(new Date('2026-03-01T00:00:00Z'));
    findMany.mockImplementation(async ({ where }: { where: { userId: string } }) => [
      { id: `conn-${where.userId}`, name: 'db', expectedBackupHours: 24, createdAt: new Date('2025-01-01T00:00:00Z') },
    ]);
    findFirst.mockResolvedValue(null);
    await runBackupWatchdog('wd-user-d');
    await runBackupWatchdog('wd-user-e');
    expect(notify.mock.calls.map(([u]) => u)).toEqual(['wd-user-d', 'wd-user-e']);
  });
});
