import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import { KeyManager, isWeakKey } from './key-manager';
import { checkJwtSecrets } from '../token.service';

const PUBLISHED_PRIMARY = '01'.repeat(32); // shipped in server/.env.example by earlier versions
const PUBLISHED_LEGACY = '00'.repeat(32);
const KEY_ENV = ['ENCRYPTION_KEY', 'ENCRYPTION_KEY_PRIMARY', 'ENCRYPTION_KEY_V1', 'ENCRYPTION_KEY_V2', 'KMS_WRAPPED_MASTER_KEY', 'NODE_ENV', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'];
const random = () => crypto.randomBytes(32).toString('hex');

describe('KeyManager keys', () => {
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(KEY_ENV.map((k) => [k, process.env[k]]));
    for (const k of KEY_ENV) delete process.env[k];
  });
  afterEach(() => {
    for (const k of KEY_ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  /** A KeyManager built from exactly these variables. */
  const manager = (env: Record<string, string>) => {
    for (const k of KEY_ENV) if (k !== 'NODE_ENV') delete process.env[k];
    Object.assign(process.env, env);
    return new KeyManager();
  };

  it('recognises published and non-random keys', () => {
    expect(isWeakKey(Buffer.from(PUBLISHED_PRIMARY, 'hex'))).toBe(true);
    expect(isWeakKey(Buffer.from(PUBLISHED_LEGACY, 'hex'))).toBe(true);
    expect(isWeakKey(Buffer.from('ab'.repeat(32), 'hex'))).toBe(true);
    expect(isWeakKey(Buffer.from('0123456789abcdef'.repeat(4), 'hex'))).toBe(false);
    expect(isWeakKey(crypto.randomBytes(32))).toBe(false);
  });

  it('refuses a published key that encrypts new values in production', () => {
    process.env.NODE_ENV = 'production';
    expect(() => manager({ ENCRYPTION_KEY_PRIMARY: PUBLISHED_PRIMARY })).toThrow(/ENCRYPTION_KEY_PRIMARY .*example value.*ENCRYPTION_KEY_V1/s);
    // ENCRYPTION_KEY alone is the key new values use
    expect(() => manager({ ENCRYPTION_KEY: PUBLISHED_LEGACY })).toThrow(/ENCRYPTION_KEY encrypts .*leave ENCRYPTION_KEY as it is/s);
    expect(() => manager({ ENCRYPTION_KEY_PRIMARY: PUBLISHED_PRIMARY.toUpperCase() })).toThrow(/example value/);
    expect(() => manager({ ENCRYPTION_KEY_PRIMARY: PUBLISHED_PRIMARY, ENCRYPTION_KEY_V1: random() })).toThrow(/ENCRYPTION_KEY_V2/);
  });

  it('only warns outside production, and allows a published key kept to read old values', () => {
    process.env.NODE_ENV = 'development';
    expect(manager({ ENCRYPTION_KEY_PRIMARY: PUBLISHED_PRIMARY }).decrypt(manager({ ENCRYPTION_KEY_PRIMARY: PUBLISHED_PRIMARY }).encrypt('x'))).toBe('x');
    process.env.NODE_ENV = 'production';
    expect(() => manager({ ENCRYPTION_KEY_PRIMARY: random(), ENCRYPTION_KEY_V1: PUBLISHED_PRIMARY, ENCRYPTION_KEY: PUBLISHED_LEGACY })).not.toThrow();
  });

  it('reads values written with the old key after the primary key is replaced, and moves them to the new one', () => {
    const oldKey = random();
    const newKey = random();
    const before = manager({ ENCRYPTION_KEY_PRIMARY: oldKey });
    const stored = before.encrypt('db-password');
    expect(stored.startsWith('primary:')).toBe(true); // the tag names the slot, not the key

    const rotating = manager({ ENCRYPTION_KEY_PRIMARY: newKey, ENCRYPTION_KEY_V1: oldKey });
    expect(rotating.decrypt(stored)).toBe('db-password');
    const moved = rotating.reencrypt(stored);
    expect(moved).not.toBeNull();
    expect(rotating.reencrypt(moved!)).toBeNull(); // already uses the primary key

    // With the old key removed, the moved value still decrypts; the old one does not
    const after = manager({ ENCRYPTION_KEY_PRIMARY: newKey });
    expect(after.decrypt(moved!)).toBe('db-password');
    expect(() => after.decrypt(stored)).toThrow();
    expect(() => after.reencrypt(stored)).toThrow();
  });

  it('moves values tagged with a decrypt-only slot to the primary key', () => {
    const oldKey = random();
    const stored = manager({ ENCRYPTION_KEY: oldKey }).encrypt('token');
    expect(stored.startsWith('legacy:')).toBe(true);
    const rotating = manager({ ENCRYPTION_KEY_PRIMARY: random(), ENCRYPTION_KEY: oldKey });
    const moved = rotating.reencrypt(stored)!;
    expect(moved.startsWith('primary:')).toBe(true);
    expect(rotating.decrypt(moved)).toBe('token');
  });

  it('refuses the example JWT secrets in production', () => {
    process.env.NODE_ENV = 'production';
    expect(() => checkJwtSecrets()).not.toThrow(); // unset: derived from the encryption key
    process.env.JWT_ACCESS_SECRET = 'your-super-secret-access-key-change-in-production';
    expect(() => checkJwtSecrets()).toThrow(/JWT_ACCESS_SECRET is the example value/);
    process.env.JWT_ACCESS_SECRET = random();
    process.env.JWT_REFRESH_SECRET = 'your-super-secret-refresh-key-change-in-production';
    expect(() => checkJwtSecrets()).toThrow(/JWT_REFRESH_SECRET/);
    process.env.NODE_ENV = 'development';
    expect(() => checkJwtSecrets()).not.toThrow();
  });
});
