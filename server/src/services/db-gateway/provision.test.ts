import { describe, it, expect } from 'vitest';
import { PRESETS, wantedBackendState } from './provision';

describe('wantedBackendState', () => {
  const base = {
    enabled: true, expiresAt: null as Date | null, privileges: PRESETS.full,
    user: { isActive: true }, connection: { writeProtected: false, liveSyncsAsTarget: [] as unknown[] },
  };
  const now = Date.parse('2026-12-09T12:00:00Z');

  it('is ACTIVE while the access can be used', () => {
    expect(wantedBackendState(base, now)).toBe('ACTIVE');
    expect(wantedBackendState({ ...base, expiresAt: new Date(now + 1000) }, now)).toBe('ACTIVE');
  });

  it('is OFF when the access is off, expired, or its owner suspended', () => {
    expect(wantedBackendState({ ...base, enabled: false }, now)).toBe('OFF');
    expect(wantedBackendState({ ...base, expiresAt: new Date(now) }, now)).toBe('OFF');
    expect(wantedBackendState({ ...base, user: { isActive: false } }, now)).toBe('OFF');
    // Off wins over paused
    expect(wantedBackendState({ ...base, enabled: false, connection: { writeProtected: true, liveSyncsAsTarget: [] } }, now)).toBe('OFF');
  });

  it('pauses write rights on a write-protected connection or the target of a live sync, not read-only accesses', () => {
    expect(wantedBackendState({ ...base, connection: { writeProtected: true, liveSyncsAsTarget: [] } }, now)).toBe('PAUSED');
    expect(wantedBackendState({ ...base, connection: { writeProtected: false, liveSyncsAsTarget: [{ id: 'l' }] } }, now)).toBe('PAUSED');
    expect(wantedBackendState({ ...base, privileges: PRESETS.read, connection: { writeProtected: true, liveSyncsAsTarget: [{ id: 'l' }] } }, now)).toBe('ACTIVE');
  });
});
