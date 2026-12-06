import crypto from 'crypto';
import { logger } from '../../config/logger';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const SALT_LENGTH = 64;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const ITERATIONS = 100000;

interface KeyVersion {
  id: string;
  key: Buffer;
  createdAt: Date;
  isPrimary: boolean;
}

interface EncryptedValue {
  version: string;
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

/** Key values shipped in server/.env.example (current and earlier versions of it). */
const PUBLISHED_KEYS = new Set(['00'.repeat(32), '01'.repeat(32), '02'.repeat(32)]);

/** A key published in this repository, or with so few distinct bytes that it can't be random. */
export function isWeakKey(key: Buffer): boolean {
  return PUBLISHED_KEYS.has(key.toString('hex')) || new Set(key).size < 8;
}

/** The environment variable a key version is loaded from. */
function keyEnvName(id: string): string {
  if (id === 'primary') return 'ENCRYPTION_KEY_PRIMARY';
  if (id === 'legacy') return 'ENCRYPTION_KEY';
  if (id === 'kms') return 'KMS_WRAPPED_MASTER_KEY';
  return `ENCRYPTION_KEY_${id.toUpperCase()}`;
}

/**
 * Key Manager with support for key rotation.
 * Supports multiple active keys with version prefixes for migrations.
 *
 * A ciphertext names the key version (slot) that wrote it, not the key itself, so
 * when a slot gets a new key (ENCRYPTION_KEY_PRIMARY replaced), values written
 * with its earlier key are still decrypted: the old value is kept in another slot
 * (ENCRYPTION_KEY_V1, ...) and tried when the named key does not fit. reencrypt()
 * and `npm run reencrypt` move stored values to the primary key.
 */
export class KeyManager {
  private keys: Map<string, KeyVersion> = new Map();
  private primaryKeyId!: string;
  private awaitingKmsUnwrap = false;

  constructor() {
    this.loadKeys();
  }

  private loadKeys(): void {
    // Load primary key
    const primaryKey = process.env.ENCRYPTION_KEY_PRIMARY;
    if (primaryKey) {
      this.addKey('primary', primaryKey, true);
    }

    // Load legacy key for decryption during rotation
    const legacyKey = process.env.ENCRYPTION_KEY;
    if (legacyKey) {
      this.addKey('legacy', legacyKey, false);
    }

    // Load additional keys for rotation
    let index = 1;
    while (true) {
      const keyEnv = process.env[`ENCRYPTION_KEY_V${index}`];
      if (!keyEnv) break;
      this.addKey(`v${index}`, keyEnv, false);
      index++;
    }

    if (process.env.KMS_WRAPPED_MASTER_KEY) {
      // Master key lives (wrapped) in AWS KMS — unwrapped in-memory at boot via
      // initializeFromKms() and always becomes the primary key. Any plaintext
      // ENCRYPTION_KEY* still loaded is decrypt-only (for rows written before
      // KMS was enabled), so new ciphertext never depends on a key on disk.
      for (const k of this.keys.values()) k.isPrimary = false;
      this.awaitingKmsUnwrap = true;
      logger.info(`KeyManager awaiting KMS-wrapped master key unwrap (${this.keys.size} env key(s) loaded decrypt-only)`);
      if (this.keys.size > 0) {
        logger.warn('⚠️  KMS_WRAPPED_MASTER_KEY is set but plaintext ENCRYPTION_KEY* values are still configured — they can still decrypt older rows. Re-encrypt under KMS (npm run reencrypt in server/) and remove them to make the kill switch effective.');
      }
      this.checkWeakKeys();
      return;
    }

    if (this.keys.size === 0) {
      throw new Error('No encryption keys configured. Set ENCRYPTION_KEY, ENCRYPTION_KEY_PRIMARY or KMS_WRAPPED_MASTER_KEY.');
    }

    this.primaryKeyId = this.keys.has('primary') ? 'primary' : (this.keys.keys().next().value ?? 'legacy');
    this.checkWeakKeys();
    logger.info(`KeyManager initialized with ${this.keys.size} key(s), primary: ${this.primaryKeyId}`);
  }

  /**
   * The key that encrypts new values must be the operator's own: in production a
   * published or non-random one stops the start. Such a key may stay as a
   * decrypt-only key while stored values are moved off it.
   */
  private checkWeakKeys(): void {
    for (const k of this.keys.values()) {
      if (!isWeakKey(k.key)) continue;
      const name = keyEnvName(k.id);
      if (k.id !== this.primaryKeyId) {
        logger.warn(`⚠️  ${name} is the example value from server/.env.example (or not random): values still encrypted with it ` +
          'can be read by anyone with a copy of the app database. Run `npm run reencrypt` in server/, then remove it.');
        continue;
      }
      // Where the current value goes so it can still read what it encrypted
      const keep = k.id === 'primary'
        ? `move the current value to ENCRYPTION_KEY_V${[...this.keys.keys()].filter((id) => /^v\d+$/.test(id)).length + 1}`
        : `leave ${name} as it is (it then only decrypts)`;
      const message = `${name} encrypts the stored credentials but is the example value from server/.env.example (or not random), ` +
        'so anyone with a copy of the app database can decrypt every stored password and key. Generate a key (openssl rand -hex 32), ' +
        `set it as ENCRYPTION_KEY_PRIMARY and ${keep}; start the app and run \`npm run reencrypt\` in server/; then remove the old key ` +
        'and change the stored passwords. See "Rotating the encryption key" in the README.';
      if (process.env.NODE_ENV === 'production') throw new Error(message);
      logger.warn(`⚠️  ${message}`);
    }
  }

  /**
   * Kill-switch mode: the primary master key was encrypted with AWS KMS
   * (KMS_WRAPPED_MASTER_KEY = base64 CiphertextBlob). It is unwrapped ONCE at
   * boot and kept only in memory. Revoking the IAM credential / KMS key policy
   * makes stolen ciphertext permanently undecryptable — the server stores no
   * usable key material.
   */
  async initializeFromKms(): Promise<void> {
    if (!this.awaitingKmsUnwrap) return;

    const wrapped = process.env.KMS_WRAPPED_MASTER_KEY!;
    const keyId = process.env.AWS_KMS_KEY_ID || undefined; // optional explicit key id/alias

    const { KMSClient, DecryptCommand } = await import('@aws-sdk/client-kms');
    const client = new KMSClient({}); // region + credentials from the standard chain (env/instance profile)

    const result = await client.send(new DecryptCommand({
      CiphertextBlob: Buffer.from(wrapped, 'base64'),
      ...(keyId ? { KeyId: keyId } : {}),
    }));
    if (!result.Plaintext) throw new Error('KMS returned empty plaintext for wrapped master key');

    const hex = Buffer.from(result.Plaintext).toString('hex');
    this.addKey('kms', hex, true);
    this.awaitingKmsUnwrap = false;
    this.primaryKeyId = 'kms';
    logger.info('🔑 KMS-wrapped master key unwrapped (memory-only, version "kms")');
  }

  private addKey(id: string, hexKey: string, isPrimary: boolean): void {
    // Buffer.from(s, 'hex') silently stops at the first non-hex character, so a
    // 64-char base64 string or passphrase would become a 0-byte key. Require
    // exactly 64 hex characters that decode to 32 bytes.
    if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) {
      throw new Error(`Encryption key ${id} must be exactly 64 hex characters (32 bytes) — generate one with: openssl rand -hex 32`);
    }
    const key = Buffer.from(hexKey, 'hex');
    if (key.length !== 32) {
      throw new Error(`Encryption key ${id} did not decode to 32 bytes`);
    }

    this.keys.set(id, {
      id,
      key,
      createdAt: new Date(),
      isPrimary,
    });
  }

  private getKey(version: string): KeyVersion | undefined {
    return this.keys.get(version);
  }

  getPrimaryKey(): Buffer {
    if (this.awaitingKmsUnwrap) {
      throw new Error('KMS master key not unwrapped yet — initCrypto() must run at boot');
    }
    const key = this.keys.get(this.primaryKeyId);
    if (!key) {
      throw new Error(`Primary key ${this.primaryKeyId} not found`);
    }
    return key.key;
  }

  /**
   * Encrypt with the primary key and add version prefix
   */
  encrypt(plaintext: string): string {
    const encrypted = this.encryptWithKey(plaintext, this.getPrimaryKey());
    return `${this.primaryKeyId}:${encrypted}`;
  }

  /**
   * Decrypt, using the appropriate key based on version prefix
   */
  decrypt(ciphertext: string): string {
    const [version, data] = ciphertext.split(':');

    if (!data) {
      // No version prefix - treat as legacy (unversioned) format
      return this.withFallback('legacy', (key) => this.decryptLegacy(ciphertext, key));
    }
    return this.withFallback(version, (key) => this.decryptWithKey(data, key));
  }

  /**
   * Decrypts with the key the ciphertext names, else with each other key: a slot
   * may hold a newer key than the one that wrote the value (see the class comment).
   * AES-GCM authenticates, so a wrong key fails instead of returning garbage.
   */
  private withFallback(version: string, attempt: (key: Buffer) => string): string {
    const named = this.keys.get(version);
    let error: unknown = null;
    if (named) {
      try {
        return attempt(named.key);
      } catch (err) {
        error = err;
      }
    }
    for (const k of this.keys.values()) {
      if (k === named) continue;
      try {
        const plaintext = attempt(k.key);
        if (!this.warnedStale) {
          this.warnedStale = true;
          logger.warn(`Some stored credentials are encrypted with an earlier key (now in ${keyEnvName(k.id)}): ` +
            'run `npm run reencrypt` in server/ to move them to the primary key.');
        }
        return plaintext;
      } catch {
        /* not this key */
      }
    }
    // Do not echo the version: it is taken from the ciphertext being decrypted
    if (!named) throw new Error('Unknown encryption key version');
    throw error;
  }

  private warnedStale = false;

  /**
   * A stored value, encrypted with the primary key: the new ciphertext, or null
   * when the value already is (then it needs no rewrite).
   */
  reencrypt(ciphertext: string): string | null {
    const [version, data] = ciphertext.split(':');
    if (data && version === this.primaryKeyId) {
      try {
        this.decryptWithKey(data, this.getPrimaryKey());
        return null;
      } catch {
        /* written with an earlier key in the same slot */
      }
    }
    return this.encrypt(this.decrypt(ciphertext));
  }

  /**
   * Encrypt with a specific key
   */
  private encryptWithKey(plaintext: string, key: Buffer): string {
    const salt = crypto.randomBytes(SALT_LENGTH);
    const iv = crypto.randomBytes(IV_LENGTH);
    const derivedKey = crypto.pbkdf2Sync(key, salt, ITERATIONS, KEY_LENGTH, 'sha512');

    const cipher = crypto.createCipheriv(ALGORITHM, derivedKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    const encryptedValue: EncryptedValue = {
      version: '', // Filled by caller
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    };

    return Buffer.from(JSON.stringify(encryptedValue)).toString('base64');
  }

  /**
   * Decrypt with a specific key
   */
  private decryptWithKey(encryptedData: string, key: Buffer): string {
    const parsed = JSON.parse(Buffer.from(encryptedData, 'base64').toString('utf8')) as EncryptedValue;

    const salt = Buffer.from(parsed.salt, 'base64');
    const iv = Buffer.from(parsed.iv, 'base64');
    const tag = Buffer.from(parsed.tag, 'base64');
    const encrypted = Buffer.from(parsed.data, 'base64');

    const derivedKey = crypto.pbkdf2Sync(key, salt, ITERATIONS, KEY_LENGTH, 'sha512');
    const decipher = crypto.createDecipheriv(ALGORITHM, derivedKey, iv);
    decipher.setAuthTag(tag);

    return decipher.update(encrypted) + decipher.final('utf8');
  }

  /**
   * Decrypt legacy (unversioned) format
   */
  private decryptLegacy(ciphertext: string, key: Buffer): string {
    const buffer = Buffer.from(ciphertext, 'base64');

    const salt = buffer.subarray(0, SALT_LENGTH);
    const iv = buffer.subarray(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
    const tag = buffer.subarray(SALT_LENGTH + IV_LENGTH, SALT_LENGTH + IV_LENGTH + TAG_LENGTH);
    const encrypted = buffer.subarray(SALT_LENGTH + IV_LENGTH + TAG_LENGTH);

    const derivedKey = crypto.pbkdf2Sync(key, salt, ITERATIONS, KEY_LENGTH, 'sha512');
    const decipher = crypto.createDecipheriv(ALGORITHM, derivedKey, iv);
    decipher.setAuthTag(tag);

    return decipher.update(encrypted) + decipher.final('utf8');
  }

  /**
   * Get all key versions (for admin purposes)
   */
  getKeyVersions(): { id: string; createdAt: Date; isPrimary: boolean }[] {
    return Array.from(this.keys.values()).map(k => ({
      id: k.id,
      createdAt: k.createdAt,
      isPrimary: k.id === this.primaryKeyId,
    }));
  }

  /**
   * Check if a ciphertext uses the primary key
   */
  needsReEncryption(ciphertext: string): boolean {
    const [version] = ciphertext.split(':');
    return version !== this.primaryKeyId;
  }
}

// Singleton instance
let keyManager: KeyManager | null = null;

export function getKeyManager(): KeyManager {
  if (!keyManager) {
    keyManager = new KeyManager();
  }
  return keyManager;
}

/**
 * Legacy-compatible encryption functions
 */
export function encrypt(plaintext: string): string {
  return getKeyManager().encrypt(plaintext);
}

export function decrypt(ciphertext: string): string {
  return getKeyManager().decrypt(ciphertext);
}

export function encryptIfPresent(value: string | null | undefined): string | null {
  if (!value) return null;
  return encrypt(value);
}

export function decryptIfPresent(value: string | null | undefined): string | null {
  if (!value) return null;
  return decrypt(value);
}
