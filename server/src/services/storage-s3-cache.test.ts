import { describe, it, expect } from 'vitest';

process.env.ENCRYPTION_KEY_PRIMARY = process.env.ENCRYPTION_KEY_PRIMARY ?? '5'.repeat(64);

import { encrypt } from './crypto.service';
import { buildS3Client } from './storage.service';

const settings = (secret: string) => ({
  region: 'eu-west-1', endpoint: 'https://s3.example.com', accessKeyId: encrypt('AKIA-SHARED'), secretAccessKey: encrypt(secret),
});

describe('S3 client cache', () => {
  it('never hands a client built with one secret to a caller with another', async () => {
    const owner = buildS3Client(settings('owner-secret'));
    const other = buildS3Client(settings('guessed-secret'));
    expect(other).not.toBe(owner);
    expect((await other.config.credentials()).secretAccessKey).toBe('guessed-secret');
    expect((await owner.config.credentials()).secretAccessKey).toBe('owner-secret');
    // The same credential still reuses its client
    expect(buildS3Client(settings('owner-secret'))).toBe(owner);
  });
});
