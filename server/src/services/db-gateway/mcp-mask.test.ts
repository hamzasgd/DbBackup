import { describe, expect, it } from 'vitest';
import {
  HIDDEN, describeRules, fieldModes, maskCell, maskEmail, maskValue, normalizeColumnRules, parseColumnRules, refusal, scrubText,
  scrubValue, type MaskConfig,
} from './mcp-mask';

const config: MaskConfig = {
  rules: [
    { table: 'customers', column: 'email', mode: 'MASK' },
    { table: 'shops', column: 'access_token', mode: 'HIDE' },
    { table: '*', column: 'password_hash', mode: 'HIDE' },
  ],
  patterns: true,
};

describe('column rules as stored', () => {
  it('leaves out what is not a rule', () => {
    expect(parseColumnRules([{ table: ' customers ', column: 'email', mode: 'MASK' }, { table: 'x', column: '', mode: 'MASK' },
      { table: 'x', column: 'y', mode: 'SHOW' }, null, 'email'])).toEqual([{ table: 'customers', column: 'email', mode: 'MASK' }]);
    expect(parseColumnRules(null)).toEqual([]);
  });

  it('keeps one rule per column, the last one given', () => {
    expect(normalizeColumnRules([
      { table: 'shops', column: 'token', mode: 'MASK' },
      { table: 'Shops', column: 'TOKEN', mode: 'HIDE' },
      { table: 'customers', column: 'email', mode: 'MASK' },
    ])).toEqual([{ table: 'customers', column: 'email', mode: 'MASK' }, { table: 'Shops', column: 'TOKEN', mode: 'HIDE' }]);
  });
});

describe('statements that name a hidden column', () => {
  it('are refused, however the column is used', () => {
    for (const sql of [
      'SELECT access_token FROM shops',
      'select id from shops where `Access_Token` like "shpat_a%"',
      'SELECT SUBSTRING(s.access_token, 1, 4) AS t FROM shops s',
      'UPDATE shops SET note = access_token',
      "PREPARE q FROM 'select access_token from shops'",
      'SELECT password_hash FROM anything',
    ]) expect(refusal(sql, config), sql).toMatch(/hidden from AI access/);
  });

  it('are let through when they do not', () => {
    for (const sql of [
      'SELECT id, name FROM shops',
      "SELECT id FROM customers WHERE email = 'a@b.com'", // masked, not hidden: it can be filtered on
      'SELECT access_token FROM other_table', // the rule is for shops
      'SELECT access_token_expires_at FROM shops', // another column
      'SELECT * FROM shops',
    ]) expect(refusal(sql, config), sql).toBeNull();
    expect(refusal('SELECT access_token FROM shops', undefined)).toBeNull();
  });
});

describe('the rule for each column of an answer', () => {
  it('follows the table and column the database names, not the alias', () => {
    expect(fieldModes([
      { name: 'id', orgName: 'id', orgTable: 'customers' },
      { name: 'x', orgName: 'email', orgTable: 'customers' },
      { name: 'access_token', orgName: 'access_token', orgTable: 'shops' },
      { name: 'email', orgName: 'email', orgTable: 'staff' },
      { name: 'p', orgName: 'password_hash', orgTable: 'staff' },
    ], config)).toEqual([null, 'MASK', 'HIDE', null, 'HIDE']);
  });

  it('goes by the name for a column with no table', () => {
    expect(fieldModes([{ name: 'email', orgName: '', orgTable: '' }, { name: 'LOWER(email)', orgName: '', orgTable: '' }], config))
      .toEqual(['MASK', null]);
  });

  it('is none without rules', () => {
    expect(fieldModes([{ name: 'email', orgName: 'email', orgTable: 'customers' }], undefined)).toEqual([null]);
  });
});

describe('values', () => {
  it('stars an e-mail address, keeping its start', () => {
    expect(maskEmail('hamza@casaapps.com')).toBe('ham***@c***.com');
    expect(maskEmail('al@x.co.uk')).toBe('a***@x***.uk');
    expect(maskValue('hamza@casaapps.com')).toBe('ham***@c***.com');
  });

  it('stars anything else, and keeps NULL', () => {
    expect(maskValue('+923001234567')).toBe('+92***');
    expect(maskValue('Hamza')).toBe('H***');
    expect(maskValue('ab')).toBe('***');
    expect(maskValue(12345)).toBe('***');
    expect(maskValue(null)).toBeNull();
  });

  it('hides a hidden column whatever it holds', () => {
    expect(maskCell(null, 'HIDE', config)).toBe(HIDDEN);
    expect(maskCell('shpat_abcdef1234567890', 'HIDE', config)).toBe(HIDDEN);
  });

  it('stars what looks like an e-mail address or a token in other columns', () => {
    expect(scrubText('Sent to hamza@casaapps.com and bob@shop.io')).toBe('Sent to ham***@c***.com and b***@s***.io');
    expect(scrubText('token shpat_notARealTokenJustATest')).toBe('token shpat_***');
    expect(scrubText('Authorization: Bearer abcdefghijklmnopqrstuvwxyz')).toBe('Authorization: Bearer ***');
    expect(scrubText('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc_def-123')).toBe('eyJ***');
    expect(scrubText('order #1001 for 2 items @ 9.99')).toBe('order #1001 for 2 items @ 9.99');
    expect(scrubValue({ to: 'hamza@casaapps.com', n: 1 })).toEqual({ to: 'ham***@c***.com', n: 1 });
    expect(scrubValue(42)).toBe(42);
  });

  it('leaves other columns alone when patterns are off', () => {
    const off = { ...config, patterns: false };
    expect(maskCell('hamza@casaapps.com', null, off)).toBe('hamza@casaapps.com');
    expect(maskCell('hamza@casaapps.com', null, config)).toBe('ham***@c***.com');
    expect(maskCell('hamza@casaapps.com', 'MASK', off)).toBe('ham***@c***.com');
  });
});

describe('the rules told to the AI', () => {
  it('names hidden and starred columns', () => {
    const text = describeRules(config);
    expect(text).toContain('shops.access_token, password_hash');
    expect(text).toContain('customers.email');
    expect(text).toContain('looks like an e-mail address or a token');
    expect(describeRules(undefined)).toBe('');
  });
});
