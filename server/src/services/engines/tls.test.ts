import { describe, it, expect } from 'vitest';
import fs from 'fs';
import { TlsFiles, mongoDriverTlsOptions, pgCliTls } from './tls';
import type { ConnectionConfig } from './base.engine';

const cfg = (sslCa: string): ConnectionConfig =>
  ({ type: 'POSTGRESQL', host: 'db.example.com', port: 5432, username: 'u', password: 'p', database: 'd', sslEnabled: true, sslCa }) as ConnectionConfig;

describe('TlsFiles', () => {
  it('keeps each connection\'s CA in its own file', () => {
    const a = new TlsFiles();
    const b = new TlsFiles();
    try {
      const source = pgCliTls(cfg('SOURCE-CA'), 'db.example.com', a).env.PGSSLROOTCERT!;
      const target = pgCliTls(cfg('TARGET-CA'), 'db.example.com', b).env.PGSSLROOTCERT!;
      expect(source).not.toBe(target);
      expect(fs.readFileSync(source, 'utf8')).toBe('SOURCE-CA\n');
      expect(fs.readFileSync(target, 'utf8')).toBe('TARGET-CA\n');
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });

  it('refuses to replace a file with another connection\'s certificate', () => {
    const files = new TlsFiles();
    try {
      const first = pgCliTls(cfg('SOURCE-CA'), 'db.example.com', files).env.PGSSLROOTCERT!;
      // The same settings again (an engine building its arguments twice) are fine
      expect(pgCliTls(cfg('SOURCE-CA'), 'db.example.com', files).env.PGSSLROOTCERT).toBe(first);
      expect(() => pgCliTls(cfg('TARGET-CA'), 'db.example.com', files)).toThrow(/already in use/);
      expect(fs.readFileSync(first, 'utf8')).toBe('SOURCE-CA\n');
    } finally {
      files.cleanup();
    }
  });
});

describe('mongoDriverTlsOptions', () => {
  const cfg = (extra: Partial<ConnectionConfig>): ConnectionConfig =>
    ({ type: 'MONGODB', host: '10.0.0.5', port: 27017, username: 'u', database: 'admin', ...extra } as ConnectionConfig);
  it('is nothing without SSL', () => {
    expect(mongoDriverTlsOptions(cfg({}))).toBeUndefined();
  });
  it('verifies against the given CA, or the system ones, and checks the real host name', () => {
    const withCa = mongoDriverTlsOptions(cfg({ sslEnabled: true, sslCa: 'CA', tlsHost: 'db.example.com' }))!;
    expect(withCa).toMatchObject({ tls: true, ca: 'CA', servername: 'db.example.com' });
    expect(withCa).not.toHaveProperty('rejectUnauthorized');
    const check = withCa.checkServerIdentity as (h: string, c: object) => Error | undefined;
    expect(check('127.0.0.1', { subject: { CN: 'other.example.com' }, subjectaltname: 'DNS:other.example.com' })).toBeInstanceOf(Error);
    expect(check('127.0.0.1', { subject: { CN: 'db.example.com' }, subjectaltname: 'DNS:db.example.com' })).toBeUndefined();
    const system = mongoDriverTlsOptions(cfg({ sslEnabled: true }))!;
    expect(system).not.toHaveProperty('ca');
    expect(system).not.toHaveProperty('servername'); // an address: no name to send
  });
});
