import { describe, it, expect } from 'vitest';
import { Readable } from 'stream';
import { PgRestoreGuard, TrustedSql } from './pg-restore-guard';

/** Runs a script through the guard, in chunks of `chunk` bytes. Returns the output after the preamble, without the final check. */
async function guard(script: string, opts: { key?: string | null; chunk?: number } = {}): Promise<{ out: string; checked: boolean; g: PgRestoreGuard }> {
  const g = new PgRestoreGuard({ restrictKey: opts.key === undefined ? 'k3y' : opts.key });
  g.read(); // the preamble: restricted mode, BEGIN and the helpers
  const bytes = Buffer.from(script, 'latin1');
  const size = opts.chunk ?? bytes.length;
  const parts: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += size) parts.push(bytes.subarray(i, i + size));
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    Readable.from(parts).pipe(g).on('data', (b: Buffer) => chunks.push(b)).on('end', resolve).on('error', reject);
    g.on('error', reject);
  });
  const all = Buffer.concat(chunks).toString('latin1');
  const check = `SELECT ${g.helperPrefix}_check_temp();\n`;
  const checked = all.endsWith(check);
  return { out: checked ? all.slice(0, -check.length) : all, checked, g };
}

const copyOf = (g: PgRestoreGuard, schema: string, table: string) =>
  new RegExp(`SELECT ${g.helperPrefix.replace('.', '\\.')}_copy\\(\\$dbbk_[0-9a-f]+\\$${schema}\\$dbbk_[0-9a-f]+\\$, \\$dbbk_[0-9a-f]+\\$${table}\\$dbbk_[0-9a-f]+\\$`);

describe('PgRestoreGuard', () => {
  it('starts with psql restricted mode, a transaction and the helpers', async () => {
    const g = new PgRestoreGuard({ restrictKey: 'abc' });
    const first = (g.read() as Buffer).toString('latin1');
    expect(first.startsWith('\\restrict abc\nBEGIN;\nCREATE TEMP TABLE')).toBe(true);
    const old = new PgRestoreGuard({ restrictKey: null });
    expect((old.read() as Buffer).toString('latin1').startsWith('BEGIN;\n')).toBe(true);
  });

  it('routes COPY through the helpers and passes table data through unchanged', async () => {
    const data = 'a\tb\\tc\n\\N\tCOPY public.x FROM stdin;\n\\\\.\n';
    const { out, g, checked } = await guard(`SET x = 1;\nCOPY public."Weird ""T""" (id, "Na me") FROM stdin;\n${data}\\.\nSELECT 1;\n`, { chunk: 7 });
    expect(out).toMatch(copyOf(g, 'public', 'Weird "T"'));
    expect(out).toContain(`\\unrestrict k3y\n`);
    expect(out).toMatch(/AS target \\gset dbbk_[0-9a-f]+_\n\\restrict k3y\nCOPY :dbbk_[0-9a-f]+_target FROM stdin;\n/);
    // the data, then the terminator and the call that loads it
    expect(out).toContain(`FROM stdin;\n${data}\\.\nSELECT ${g.helperPrefix}_done();\nSELECT 1;\n`);
    expect(out.startsWith('SET x = 1;\n')).toBe(true);
    expect(checked).toBe(true);
  });

  it('passes the column names, unquoted, and handles tables without columns', async () => {
    const { out } = await guard('COPY s.t (a, "B c", "x""y") FROM stdin;\n\\.\nCOPY s.empty  FROM stdin;\n\n\\.\n');
    expect(out).toMatch(/ARRAY\[(\$dbbk_[0-9a-f]+\$)a\1, \1B c\1, \1x"y\1\]::pg_catalog\.text\[\]/);
    expect(out).toMatch(/\$dbbk_[0-9a-f]+\$empty\$dbbk_[0-9a-f]+\$, ARRAY\[\]::pg_catalog\.text\[\]\) AS target/);
  });

  it('without restricted mode, does not toggle it', async () => {
    const { out } = await guard('COPY public.t (a) FROM stdin;\n1\n\\.\n', { key: null });
    expect(out).not.toContain('restrict');
    expect(out).toMatch(/AS target \\gset dbbk_[0-9a-f]+_\nCOPY :dbbk_[0-9a-f]+_target FROM stdin;\n1\n\\\.\n/);
  });

  it('text that looks like COPY inside quotes, comments and function bodies is left alone', async () => {
    const script = [
      "CREATE FUNCTION public.f() RETURNS text LANGUAGE plpgsql AS $_$",
      'BEGIN RETURN 1; END;',
      'COPY public.t (a) FROM stdin;',
      '\\.',
      '$_$;',
      "COMMENT ON TABLE public.t IS 'x;",
      'COPY public.t (a) FROM stdin;',
      "it''s';",
      "SELECT E'\\';\nCOPY public.t (a) FROM stdin;\n';",
      'SELECT 1 /* outer /* nested */ ; COPY public.t (a) FROM stdin; */;',
      'SELECT "a;',
      'COPY public.t (a) FROM stdin;";',
      "SELECT $tag$ $other$ ; COPY public.t (a) FROM stdin; $tag$;",
      "SELECT 'line one'",
      "'; COPY public.t (a) FROM stdin; still a string';",
      '-- COPY public.t (a) FROM stdin;',
      '',
    ].join('\n');
    const { out } = await guard(script, { chunk: 5 });
    expect(out).not.toContain('_copy(');
    expect(out).toBe(script);
  });

  it('semicolons inside BEGIN ATOMIC ... END do not end the statement', async () => {
    const script = [
      'CREATE FUNCTION public.g(a integer) RETURNS integer',
      '    LANGUAGE sql',
      '    BEGIN ATOMIC',
      '  SELECT CASE WHEN a > 0 THEN 1 ELSE 2 END;',
      '  COPY public.t (a) FROM stdin;',
      'END;',
      'COPY public.t (a) FROM stdin;',
      '1',
      '\\.',
      '',
    ].join('\n');
    const { out } = await guard(script);
    expect(out.match(/_copy\(/g)).toHaveLength(1);
    expect(out.startsWith(script.slice(0, script.indexOf('END;\n') + 5))).toBe(true);
  });

  it('an E-string continued on the next line keeps its backslash escapes', async () => {
    // psql reads 'b\'' as part of the same E-string, so the COPY is inside it
    const script = "SELECT E'a'\n'b\\'; COPY public.t (a) FROM stdin; ';\n";
    const { out } = await guard(script);
    expect(out).toBe(script);
  });

  it('runs ADD CONSTRAINT ... CHECK through the helpers', async () => {
    const stmt = 'ALTER TABLE public."T"\n    ADD CONSTRAINT c CHECK (public.ok(t.*));';
    const { out, g } = await guard(`${stmt}\nALTER TABLE ONLY public.t\n    ADD CONSTRAINT t_pkey PRIMARY KEY (id);\n`);
    expect(out).toMatch(new RegExp(`^SELECT ${g.helperPrefix.replace('.', '\\.')}_alter\\((\\$dbbk_[0-9a-f]+\\$)public\\1, \\1T\\1, \\1${stmt.slice(0, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1\\);\n`));
    expect(out).toContain('ALTER TABLE ONLY public.t\n    ADD CONSTRAINT t_pkey PRIMARY KEY (id);\n');
  });

  it("drops the backup's own \\restrict lines and large-object BEGIN / COMMIT", async () => {
    const { out } = await guard('\\restrict AbC123\nSET a = 1;\nBEGIN;\nSELECT pg_catalog.lo_create(1);\nCOMMIT;\n\\unrestrict AbC123\n');
    expect(out).toBe('SET a = 1;\n\nSELECT pg_catalog.lo_create(1);\n\n');
  });

  it.each([
    ['\\! touch /tmp/x\n', /psql command/],
    ['SELECT 1 \\gexec\n', /psql command/],
    ['\\connect other\n', /psql command/],
    ['SELECT 1;\n\\o /tmp/out\n', /psql command/],
    ['COMMIT; BEGIN;\nROLLBACK;\n', /transaction command/],
    ['SET ROLE postgres;\n', /role change/],
    ['SET SESSION AUTHORIZATION alice;\n', /role change/],
    ['COPY public.t (a) FROM stdin WITH (FORMAT csv);\n', /Unsupported COPY/],
    ['COPY public.t (a) TO stdout;\n', /Unsupported COPY/],
    ['COPY public.t (a) FROM stdin; SELECT 1;\n1\n\\.\n', /after a COPY/],
    ['COPY public.t (a) FROM stdin;\n1\n2\n', /incomplete/],
    ["SELECT 'unterminated\n", /incomplete/],
    ['SELECT 1', /incomplete/],
  ])('refuses %j', async (script, error) => {
    await expect(guard(script as string)).rejects.toThrow(error as RegExp);
  });

  it('keeps bytes that are not ASCII', async () => {
    const script = Buffer.concat([Buffer.from("COMMENT ON TABLE public.t IS '"), Buffer.from('héllo ☃ \u{1F600}'), Buffer.from("';\n")]).toString('latin1');
    const { out } = await guard(script, { chunk: 3 });
    expect(Buffer.from(out, 'latin1').toString('utf8').startsWith("COMMENT ON TABLE public.t IS 'héllo ☃ \u{1F600}';\n")).toBe(true);
  });

  it('passes SQL of the app through between parts that end with a complete statement', async () => {
    const g = new PgRestoreGuard({ restrictKey: 'k3y' });
    g.read();
    const chunks: Buffer[] = [];
    g.on('data', (b: Buffer) => chunks.push(b));
    const done = new Promise((resolve, reject) => { g.on('end', resolve); g.on('error', reject); });
    g.write(Buffer.from('\\restrict AbC\nSET a = 1;\nCOPY public.t (a) FROM stdin;\n1\n\\.\n\\unrestrict AbC\n'));
    g.write(new TrustedSql("SELECT 'step two';\n"));
    g.write(Buffer.from('SELECT 2;')); // no newline at the end of a part
    g.write(new TrustedSql('SELECT 3;\n'));
    g.end();
    await done;
    const out = Buffer.concat(chunks).toString('latin1');
    expect(out).toMatch(new RegExp(`_done\\(\\);\nSELECT 'step two';\nSELECT 2;SELECT 3;\nSELECT ${g.helperPrefix.replace('.', '\\.')}_check_temp\\(\\);\n$`));
    expect(out).not.toContain('AbC');
  });

  it.each([
    ["SELECT 'open\n", /middle of a statement/],
    ['SELECT 1\n', /middle of a statement/],
    ['COPY public.t (a) FROM stdin;\n1\n', /inside the data/],
  ])('refuses SQL of the app after a part that ends in %j', async (part, error) => {
    const g = new PgRestoreGuard({ restrictKey: null });
    g.read();
    g.resume();
    const failed = new Promise((_, reject) => g.on('error', reject));
    g.write(Buffer.from(part as string));
    g.write(new TrustedSql('SELECT 1;\n'));
    await expect(failed).rejects.toThrow(error as RegExp);
  });
  // psql reads '...' by standard_conforming_strings, which a backup can turn off: 'a\'' is then one
  // string, and the line after it a command. Without \restrict this check is all there is.
  it('refuses a string that ends differently with standard_conforming_strings off', async () => {
    await expect(guard("SELECT 'a\\'';\n\\! id\n--';\n", { key: null })).rejects.toThrow(/backslash right before a quote/);
    await expect(guard("SELECT 'a\\\\\\'';\n\\! id\n--';\n", { key: null })).rejects.toThrow(/backslash right before a quote/);
    await expect(guard("COMMENT ON TABLE public.t IS 'C:\\dir\\';\n")).rejects.toThrow(/backslash right before a quote/);
  });

  it('refuses to turn standard_conforming_strings off, and keeps the line pg_dump writes', async () => {
    for (const sql of [
      'SET standard_conforming_strings = off;\n',
      "SET SESSION standard_conforming_strings TO 'off';\n",
      'SET LOCAL standard_conforming_strings = on;\n',
      'RESET standard_conforming_strings;\n',
    ]) await expect(guard(sql), sql).rejects.toThrow(/how strings are read/);
    const ok = "SET standard_conforming_strings = on;\nSET standard_conforming_strings TO 'on';\n";
    expect((await guard(ok)).out).toBe(ok);
  });

  it('passes backslashes in a string that read the same either way', async () => {
    const sql = "ALTER TABLE public.t ADD CONSTRAINT c CHECK ((a ~ '^\\d+\\.\\d+$'::text)) NOT VALID;\nSELECT 'a\\\\', E'it\\'s', 'x\\y';\n";
    const { out } = await guard(sql);
    expect(out).toContain("'^\\d+\\.\\d+$'");
    expect(out).toContain("SELECT 'a\\\\', E'it\\'s', 'x\\y';");
  });
});
