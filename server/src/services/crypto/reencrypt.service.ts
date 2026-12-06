import { prisma } from '../../config/database';
import { getKeyManager } from './key-manager';

/** The columns that hold values encrypted with the KeyManager, per table. */
const ENCRYPTED = {
  connection: ['host', 'username', 'password', 'database', 'sslCa', 'sslCert', 'sslKey', 'sshHost', 'sshUsername', 'sshPrivateKey', 'sshPassphrase'],
  storageSettings: ['accessKeyId', 'secretAccessKey', 'gdriveClientSecret', 'gdriveRefreshToken', 'backupPassphrase'],
  notificationSettings: ['smtpPass', 'slackWebhookUrl', 'discordWebhookUrl', 'telegramBotToken', 'whatsappAccessToken'],
  dbAccess: ['backendPassword'],
} as const;

/** Columns that older versions stored in plain text: such a value is encrypted as it is. */
const ONCE_PLAINTEXT = new Set(['discordWebhookUrl']);

export interface ReencryptResult {
  /** Values written again with the primary key */
  rewritten: number;
  /** Values already encrypted with the primary key */
  current: number;
  /** Values no configured key decrypts: left as they are (table.column of each) */
  unreadable: string[];
}

type Table = keyof typeof ENCRYPTED;

/** The value encrypted with the primary key, or null when it already is. */
function reencryptValue(column: string, value: string): string | null {
  const km = getKeyManager();
  if (ONCE_PLAINTEXT.has(column) && /^https?:\/\//i.test(value)) return km.encrypt(value);
  return km.reencrypt(value);
}

/**
 * Encrypts every stored credential with the primary key, so that the keys kept
 * only to read older values (ENCRYPTION_KEY_V<n>, ENCRYPTION_KEY) can be removed.
 * A value is written only if it did not change meanwhile; one that no key
 * decrypts is left untouched and reported.
 */
export async function reencryptStoredCredentials(): Promise<ReencryptResult> {
  const result: ReencryptResult = { rewritten: 0, current: 0, unreadable: [] };

  for (const table of Object.keys(ENCRYPTED) as Table[]) {
    const columns = ENCRYPTED[table];
    // Prisma's delegates differ per table; only the shared calls are used here
    const delegate = prisma[table] as unknown as {
      findMany(args: object): Promise<Array<Record<string, unknown>>>;
      updateMany(args: object): Promise<{ count: number }>;
    };
    const select = Object.fromEntries(['id', ...columns, ...(table === 'storageSettings' ? ['backupPassphraseHistory'] : [])].map((c) => [c, true]));
    const rows = await delegate.findMany({ select });

    for (const row of rows) {
      for (const column of columns) {
        const value = row[column];
        if (typeof value !== 'string' || value === '') continue;
        let next: string | null;
        try {
          next = reencryptValue(column, value);
        } catch {
          result.unreadable.push(`${table}.${column} (id ${row.id})`);
          continue;
        }
        if (next === null) {
          result.current++;
          continue;
        }
        const { count } = await delegate.updateMany({ where: { id: row.id, [column]: value }, data: { [column]: next } });
        if (count === 1) result.rewritten++;
      }

      // Earlier backup passphrases: a JSON array of encrypted values
      const history = row.backupPassphraseHistory;
      if (Array.isArray(history) && history.length > 0) {
        let changed = 0;
        const next = history.map((entry) => {
          if (typeof entry !== 'string') return entry;
          try {
            const value = reencryptValue('backupPassphraseHistory', entry);
            if (value === null) {
              result.current++;
              return entry;
            }
            changed++;
            return value;
          } catch {
            result.unreadable.push(`${table}.backupPassphraseHistory (id ${row.id})`);
            return entry;
          }
        });
        if (changed > 0) {
          const { count } = await delegate.updateMany({
            where: { id: row.id, backupPassphraseHistory: { equals: history } },
            data: { backupPassphraseHistory: next },
          });
          if (count === 1) result.rewritten += changed;
        }
      }
    }
  }
  return result;
}
