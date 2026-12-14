import type { ColumnMode } from '../../services/db-access.service'

/**
 * Whether a column looks sensitive by its name, for the suggestions of AI access: 'HIDE' for a secret, 'MASK' for
 * something personal, null for neither.
 *
 * It goes by what the name ends in, not by a word anywhere in it: `contact_email` holds an address, while
 * `email_type`, `warning_email_sent_at`, `email_id` and `reward_expiry_email_enabled` are about an e-mail and hold
 * none. Likewise `access_token` is a secret, and `input_tokens` and `token_type` are not.
 */
export function sensitiveColumn(name: string): ColumnMode | null {
  // snake_case, kebab-case and camelCase alike: contact_email, phoneNumber, dateOfBirth
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  if (!words.length) return null
  const last = words[words.length - 1]
  const before = words[words.length - 2] ?? ''
  const has = (...any: string[]) => words.some((w) => any.includes(w))

  // A copy that is already starred
  if (last === 'masked') return null
  // A hash of a secret or of an address still stands for it
  if (last === 'hash' || last === 'digest') {
    if (has('password', 'passwd', 'pwd')) return 'HIDE'
    return has('token', 'secret', 'key', 'email', 'phone') ? 'MASK' : null
  }

  if (['password', 'passwd', 'pwd', 'secret', 'token', 'credential', 'credentials', 'passphrase'].includes(last)) return 'HIDE'
  if (last === 'key' && ['api', 'private', 'secret', 'access', 'signing', 'encryption'].includes(before)) return 'HIDE'
  if (/^(api|private|secret)key$/.test(last) || /^(auth|access|refresh|api)token$/.test(last)) return 'HIDE'

  if (['email', 'emails', 'mail', 'phone', 'mobile', 'telephone', 'iban', 'ssn', 'dob', 'surname', 'ip'].includes(last)) return 'MASK'
  if (last === 'number' && ['phone', 'mobile', 'telephone', 'passport', 'card', 'account'].includes(before)) return 'MASK'
  if (/^(first|last|full|middle|sur|given|family)name$/.test(last) || /^(phone|mobile)(number|no)$/.test(last)) return 'MASK'
  if (last === 'name' && ['first', 'last', 'full', 'middle', 'given', 'family', 'customer', 'contact'].includes(before)) return 'MASK'
  if (/^address(es|\d)?$/.test(last) || (before === 'address' && /^(line|\d)/.test(last))) return 'MASK'
  if (last === 'birth' || last === 'birthday' || last === 'birthdate' || /^dateofbirth$/.test(last)) return 'MASK'
  return null
}
