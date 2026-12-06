import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import { readTextPrefix } from './read-prefix';

describe('readTextPrefix', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-prefix-'));
  afterEach(() => {
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
  });
  const files = () => fs.readdirSync(dir).sort();

  it('reads only the start of a large gzip file and writes nothing next to it', async () => {
    const gz = path.join(dir, 'shop.sql.gz');
    fs.writeFileSync(gz, gzipSync(Buffer.alloc(64 * 1024 * 1024, 'INSERT INTO t VALUES (1);\n')));
    const text = await readTextPrefix(gz, 1024, true);
    expect(text).toHaveLength(1024);
    expect(text.startsWith('INSERT INTO t VALUES (1);\n')).toBe(true);
    expect(files()).toEqual(['shop.sql.gz']);
  });

  it('fails on a truncated gzip file and leaves nothing behind', async () => {
    const gz = path.join(dir, 'cut.sql.gz');
    const whole = gzipSync(Buffer.from('CREATE TABLE t (id int);\n'.repeat(10_000)));
    fs.writeFileSync(gz, whole.subarray(0, whole.length >> 1));
    await expect(readTextPrefix(gz, 5 * 1024 * 1024, true)).rejects.toThrow(/unexpected end of file/);
    expect(files()).toEqual(['cut.sql.gz']);
  });

  it('reads a plain file up to the limit, and a missing file is an error', async () => {
    const plain = path.join(dir, 'shop.sql');
    fs.writeFileSync(plain, 'CREATE TABLE a (id int);\n'.repeat(100));
    expect(await readTextPrefix(plain, 10, false)).toBe('CREATE TAB');
    expect(await readTextPrefix(plain, 1 << 20, false)).toHaveLength(2500);
    await expect(readTextPrefix(path.join(dir, 'gone.sql'), 10, false)).rejects.toThrow(/ENOENT/);
    await expect(readTextPrefix(path.join(dir, 'gone.sql.gz'), 10, true)).rejects.toThrow(/ENOENT/);
  });
});
