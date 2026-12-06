/**
 * Encrypts every stored credential with the current primary key.
 * Run after changing ENCRYPTION_KEY_PRIMARY (see "Rotating the encryption key"
 * in the README), then remove the decrypt-only key:
 *
 *   npm run reencrypt          (in server/, after npm run build)
 */
import 'dotenv/config';
import { prisma } from '../config/database';
import { initCrypto } from '../services/crypto.service';
import { reencryptStoredCredentials } from '../services/crypto/reencrypt.service';

async function main(): Promise<number> {
  await initCrypto();
  const { rewritten, current, unreadable } = await reencryptStoredCredentials();
  console.log(`Re-encrypted ${rewritten} value(s); ${current} already used the primary key.`);
  if (unreadable.length > 0) {
    console.error(`${unreadable.length} value(s) could not be decrypted with any configured key and were left as they are:`);
    for (const u of unreadable) console.error(`  ${u}`);
    console.error('Keep the old keys configured until these are re-entered or deleted.');
    return 1;
  }
  console.log('Every stored credential now uses the primary key: the old keys can be removed.');
  return 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    console.error('Re-encryption failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
