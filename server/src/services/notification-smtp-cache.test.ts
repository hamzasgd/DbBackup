import { describe, it, expect, vi } from 'vitest';

process.env.ENCRYPTION_KEY_PRIMARY = process.env.ENCRYPTION_KEY_PRIMARY ?? '5'.repeat(64);

import { encrypt } from './crypto.service';
import { getTransporter } from './notification.service';

const smtp = (pass: string, smtpSecure = false) => ({ smtpHost: 'smtp.example.com', smtpPort: 587, smtpUser: 'alerts@example.com', smtpPass: encrypt(pass), smtpSecure });
/** The login a (pooled) transporter would use */
const login = (t: ReturnType<typeof getTransporter>) => (t.transporter as unknown as { options: { auth?: { pass?: string } } }).options.auth?.pass;

describe('SMTP transporter cache', () => {
  it('never gives one account the transporter another account logged in with', () => {
    const owner = getTransporter('user-a', smtp('owner-password'));
    const other = getTransporter('user-b', smtp('guessed-password'));
    expect(other).not.toBe(owner);
    expect(login(owner)).toBe('owner-password');
    expect(login(other)).toBe('guessed-password');
    // Even with the very same settings, accounts do not share
    expect(getTransporter('user-c', smtp('owner-password'))).not.toBe(owner);
  });

  it('reuses an account\'s transporter until its settings change, then closes it', () => {
    const first = getTransporter('user-d', smtp('pw-1'));
    expect(getTransporter('user-d', smtp('pw-1'))).toBe(first);
    const close = vi.spyOn(first, 'close');
    const changed = getTransporter('user-d', smtp('pw-1', true));
    expect(changed).not.toBe(first);
    expect(close).toHaveBeenCalled();
    expect(getTransporter('user-d', smtp('pw-2'))).not.toBe(changed);
  });
});
