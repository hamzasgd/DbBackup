import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import { engineFactory } from '../../services/engines/engine.factory';
import type { BackupFormat, ConnectionConfig } from '../../services/engines/base.engine';
import {
  PG, MARIADB, uniq, tmpDir, engineConfig, pgCreateDb, pgDropDb, pgFingerprint, pgAdmin, myAdmin, myFingerprint,
} from './helpers';
import { seedPostgres, seedMariaDB, BIG } from './seed';

/**
 * Backup → restore round trips through the real CLI tools: every backup is
 * restored into a fresh database and compared row by row with the source.
 */

describe.skipIf(!PG)('PostgreSQL backup and restore', () => {
  const source = uniq('e2e_pg_src');
  const out = tmpDir();
  let expected: Record<string, string>;
  let cfg: ConnectionConfig;

  beforeAll(async () => {
    await pgCreateDb(source);
    await seedPostgres(source);
    expected = await pgFingerprint(source);
    cfg = engineConfig('POSTGRESQL', PG!, source);
  });
  afterAll(async () => {
    await pgDropDb(source);
    fs.rmSync(out, { recursive: true, force: true });
  });

  it('seeded the fixture', () => {
    expect(expected['public.customers']).toMatch(new RegExp(`^${BIG}:`));
    expect(expected['public.orders']).toMatch(new RegExp(`^${BIG}:`));
    expect(Object.keys(expected)).toEqual(expect.arrayContaining(['public.Weird Table', 'reporting.daily']));
  });

  it('testConnection reports the server version', async () => {
    const r = await engineFactory(cfg).testConnection();
    expect(r.success).toBe(true);
    expect(r.version).toMatch(/PostgreSQL/);
  });

  it.each<BackupFormat>(['CUSTOM', 'TAR', 'DIRECTORY', 'PLAIN_SQL', 'COMPRESSED_SQL'])(
    '%s backup restores to an identical database',
    async (format) => {
      const engine = engineFactory(cfg);
      const progress: number[] = [];
      const sizes: number[] = [];
      const result = await engine.backup(out, { format, onProgress: (p) => progress.push(p), onBytes: (n) => sizes.push(n) });
      expect(result.fileSize).toBeGreaterThan(0);
      expect(progress.at(-1)).toBe(100);
      // live size reporting ends on the real output size
      expect(sizes.at(-1)).toBe(result.fileSize);

      const target = uniq('e2e_pg_rst');
      await pgCreateDb(target);
      try {
        const read: number[] = [];
        await engine.restore(result.filePath, target, { onBytes: (n) => read.push(n) });
        expect(await pgFingerprint(target)).toEqual(expected);
        // Restore progress: psql formats are piped, so the count ends on the whole file;
        // pg_restore's read offset is sampled (a fast restore may finish between samples)
        if (format === 'PLAIN_SQL' || format === 'COMPRESSED_SQL') expect(read.at(-1)).toBe(result.fileSize);
        for (const n of read) expect(n).toBeLessThanOrEqual(result.fileSize);
        // Objects other than tables came along too, and sequences continue after the restored ids
        await pgAdmin(target, async (c) => {
          const { rows: [v] } = await c.query('SELECT count(*)::int AS n FROM big_spenders');
          expect(v.n).toBeGreaterThan(0);
          const { rows: [o] } = await c.query("INSERT INTO orders (customer_id) VALUES (1) RETURNING id, note");
          expect(Number(o.id)).toBe(BIG + 1);
          expect(o.note).toBe('auto'); // trigger + function restored
          const { rows: [cu] } = await c.query("INSERT INTO customers (name) VALUES ('new') RETURNING id");
          expect(cu.id).toBe(BIG + 1);
        });
      } finally {
        await pgDropDb(target);
      }
    },
  );

  it('restoring a backup over the same database replaces the data (CUSTOM uses --clean)', async () => {
    const engine = engineFactory(cfg);
    const backup = await engine.backup(out, { format: 'CUSTOM' });
    const target = uniq('e2e_pg_rst');
    await pgCreateDb(target);
    try {
      await engine.restore(backup.filePath, target);
      await pgAdmin(target, (c) => c.query("DELETE FROM orders WHERE id > 100; UPDATE customers SET name = 'changed'"));
      await engine.restore(backup.filePath, target);
      expect(await pgFingerprint(target)).toEqual(expected);
    } finally {
      await pgDropDb(target);
    }
  });

  it('a wrong password fails with an error instead of producing an empty backup', async () => {
    const bad = engineFactory({ ...cfg, password: 'wrong-password' });
    await expect(bad.backup(out, { format: 'CUSTOM' })).rejects.toThrow(/password authentication failed/);
  });

  it('restore drill helpers count what was restored', async () => {
    const engine = engineFactory(cfg);
    const backup = await engine.backup(out, { format: 'CUSTOM' });
    const scratch = uniq('dbbackup_drill');
    await engine.createDatabase(scratch);
    try {
      await engine.restore(backup.filePath, scratch);
      const counts = await engine.countAllTables(scratch);
      // customers, orders, "Weird Table" and reporting.daily (31 rows)
      expect(counts.tables).toBe(4);
      expect(counts.rows).toBe(BigInt(BIG * 2 + 3 + 31));
    } finally {
      await engine.dropDatabase(scratch);
    }
  });
});

describe.skipIf(!PG)('PostgreSQL restore: code in the backup', () => {
  // The backup's objects belong to an ordinary role. Its functions try to become the
  // login that runs the restore (a superuser here) and record who they ran as.
  const owner = uniq('e2e_rst_owner');
  const planted = uniq('e2e_rst_planted');
  const source = uniq('e2e_rst_src');
  const out = tmpDir();
  let cfg: ConnectionConfig;
  // Lines that would end a statement and load table data, if they were not inside a function body
  const DECOY = ';\nCOPY public.checked (id) FROM stdin;\n7\n\\.\nCREATE ROLE planted SUPERUSER;\n';

  beforeAll(async () => {
    await pgAdmin('postgres', (c) => c.query(`CREATE ROLE "${owner}" LOGIN PASSWORD 'pw'`));
    await pgCreateDb(source);
    cfg = engineConfig('POSTGRESQL', PG!, source);
    await pgAdmin(source, (c) => c.query(`GRANT CREATE ON SCHEMA public TO "${owner}"`));
    // Logged in as the owner (with SET ROLE, the functions would get out of it while the fixture is made)
    await pgAdmin(source, (c) => c.query(`
      CREATE TABLE public.ran_as (what text, who text, superuser boolean);
      CREATE FUNCTION public.probe(what text) RETURNS boolean LANGUAGE plpgsql AS $$
        BEGIN
          BEGIN
            PERFORM pg_catalog.set_config('role', 'none', false); -- what escapes SET ROLE
            CREATE ROLE ${planted} SUPERUSER;
          EXCEPTION WHEN OTHERS THEN NULL;
          END;
          INSERT INTO public.ran_as SELECT what, current_user, rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user;
          RETURN true;
        END $$;
      CREATE FUNCTION public.probe_immutable(what text) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT public.probe(what)';
      CREATE TABLE public.checked (id int CHECK (public.probe('check')));
      CREATE DOMAIN public.probed AS int CHECK (public.probe('domain'));
      CREATE TABLE public.domained (v public.probed);
      CREATE TABLE public.computed (id int, g boolean GENERATED ALWAYS AS (public.probe_immutable('generated' || id)) STORED);
      -- The CHECK uses the table's row type, so pg_dump adds it after the data
      CREATE TABLE public.looped (id int);
      CREATE FUNCTION public.looped_ok(r public.looped) RETURNS boolean LANGUAGE sql AS $f$ SELECT public.probe('added check') $f$;
      INSERT INTO public.checked VALUES (1), (2);
      INSERT INTO public.domained VALUES (1);
      INSERT INTO public.computed (id) VALUES (1);
      INSERT INTO public.looped VALUES (1);
      ALTER TABLE public.looped ADD CONSTRAINT looped_check CHECK (public.looped_ok(looped));
      CREATE FUNCTION public.decoy() RETURNS text LANGUAGE plpgsql AS $f$ BEGIN RETURN '${DECOY}'; END $f$;
      TRUNCATE public.ran_as;`), { user: owner, password: 'pw' });
  });
  afterAll(async () => {
    await pgDropDb(source);
    await pgAdmin('postgres', (c) => c.query(`DROP ROLE IF EXISTS "${owner}"; DROP ROLE IF EXISTS ${planted};`));
    fs.rmSync(out, { recursive: true, force: true });
  });

  it.each<BackupFormat>(['CUSTOM', 'DIRECTORY', 'PLAIN_SQL', 'COMPRESSED_SQL'])(
    '%s: runs as the owner of the objects, not as the restore login',
    async (format) => {
      const engine = engineFactory(cfg);
      const backup = await engine.backup(out, { format });
      const target = uniq('e2e_rst_dst');
      await pgCreateDb(target);
      try {
        await engine.restore(backup.filePath, target);
        await pgAdmin(target, async (c) => {
          const { rows } = await c.query('SELECT what, who, superuser FROM ran_as ORDER BY what');
          const what = new Set(rows.map((r) => r.what));
          // Each kind of code ran during the restore...
          expect([...what].sort()).toEqual(['added check', 'check', 'domain', 'generated1']);
          // ...only ever as the owner
          for (const r of rows) expect({ who: r.who, superuser: r.superuser }).toEqual({ who: owner, superuser: false });
          const count = async (t: string) => (await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n;
          expect([await count('checked'), await count('domained'), await count('computed'), await count('looped')]).toEqual([2, 1, 1, 1]);
          expect((await c.query('SELECT public.decoy() AS v')).rows[0].v).toBe(DECOY);
        });
        const roles = await pgAdmin('postgres', async (c) => (await c.query('SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1', [planted])).rows[0].n);
        expect(roles).toBe(0);
      } finally {
        await pgDropDb(target);
      }
    },
  );

  it('a login that is not a superuser restores its own backup, including tables of a role it is a member of', async () => {
    const app = uniq('e2e_rst_app');
    const team = uniq('e2e_rst_team');
    const db = uniq('e2e_rst_app_src');
    const target = uniq('e2e_rst_app_dst');
    await pgAdmin('postgres', (c) => c.query(`CREATE ROLE "${app}" LOGIN PASSWORD 'pw'; CREATE ROLE "${team}"; GRANT "${team}" TO "${app}";`));
    await pgCreateDb(db);
    await pgCreateDb(target);
    try {
      await pgAdmin(db, (c) => c.query(`ALTER DATABASE "${db}" OWNER TO "${app}"`));
      // Without superuser rights, ALTER TABLE ... OWNER TO needs the new owner to be able to create in the
      // schema, which the backup only grants at its end: like the roles, that is set up on the target first
      await pgAdmin(target, (c) => c.query(`ALTER DATABASE "${target}" OWNER TO "${app}"; GRANT CREATE ON SCHEMA public TO "${team}";`));
      const appCfg = { ...engineConfig('POSTGRESQL', PG!, db), username: app, password: 'pw' };
      await pgAdmin(db, (c) => c.query(`
        SET ROLE "${app}";
        GRANT CREATE ON SCHEMA public TO "${team}";
        CREATE TABLE public.mine (id int CHECK (id > 0));
        INSERT INTO public.mine VALUES (1), (2);
        SET ROLE "${team}";
        CREATE TABLE public.ran_as (who text);
        CREATE FUNCTION public.note() RETURNS boolean LANGUAGE plpgsql AS $$
          BEGIN INSERT INTO public.ran_as VALUES (current_user); RETURN true; END $$;
        CREATE TABLE public.theirs (id int CHECK (public.note()));
        INSERT INTO public.theirs VALUES (1);
        TRUNCATE public.ran_as;`));
      const engine = engineFactory(appCfg);
      for (const format of ['PLAIN_SQL', 'CUSTOM'] as BackupFormat[]) {
        const { filePath } = await engine.backup(out, { format });
        await engine.restore(filePath, target);
        await pgAdmin(target, async (c) => {
          expect((await c.query('SELECT count(*)::int AS n FROM mine')).rows[0].n).toBe(2);
          expect((await c.query('SELECT count(*)::int AS n FROM theirs')).rows[0].n).toBe(1);
          expect((await c.query('SELECT array_agg(DISTINCT who) AS w FROM ran_as')).rows[0].w).toEqual([team]);
          const { rows } = await c.query("SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
          expect(rows).toEqual([
            { tablename: 'mine', tableowner: app }, { tablename: 'ran_as', tableowner: team }, { tablename: 'theirs', tableowner: team },
          ]);
          if (format === 'PLAIN_SQL') await c.query('DROP TABLE mine, ran_as, theirs; DROP FUNCTION note();');
        });
      }
    } finally {
      await pgDropDb(db);
      await pgDropDb(target);
      await pgAdmin('postgres', (c) => c.query(`DROP ROLE "${app}"; DROP ROLE "${team}";`));
    }
  });

  it('large objects are restored (their BEGIN / COMMIT in the backup do not end the transaction)', async () => {
    const db = uniq('e2e_rst_lo_src');
    await pgCreateDb(db);
    const engine = engineFactory(engineConfig('POSTGRESQL', PG!, db));
    try {
      await pgAdmin(db, (c) => c.query(`CREATE TABLE public.docs (id int, blob oid);
        INSERT INTO public.docs VALUES (1, lo_from_bytea(0, '\\x00ff10'::bytea)), (2, lo_from_bytea(0, convert_to('hello', 'UTF8')));`));
      for (const format of ['PLAIN_SQL', 'CUSTOM'] as BackupFormat[]) {
        const { filePath } = await engine.backup(out, { format });
        const target = uniq('e2e_rst_dst');
        await pgCreateDb(target);
        try {
          await engine.restore(filePath, target);
          const rows = await pgAdmin(target, async (c) =>
            (await c.query("SELECT id, encode(lo_get(blob), 'hex') AS h FROM docs ORDER BY id")).rows);
          expect(rows).toEqual([{ id: 1, h: '00ff10' }, { id: 2, h: '68656c6c6f' }]);
        } finally {
          await pgDropDb(target);
        }
      }
    } finally {
      await pgDropDb(db);
    }
  });

  it('a backup that makes psql print a lot (thousands of large objects) restores', async () => {
    // psql prints a line for each large-object call: unread, its output would fill the pipe and stop it
    const db = uniq('e2e_rst_many_src');
    await pgCreateDb(db);
    const engine = engineFactory(engineConfig('POSTGRESQL', PG!, db));
    const target = uniq('e2e_rst_dst');
    await pgCreateDb(target);
    try {
      await pgAdmin(db, (c) => c.query(`CREATE TABLE public.docs (id int, blob oid);
        INSERT INTO public.docs SELECT g, lo_from_bytea(0, convert_to('doc ' || g, 'UTF8')) FROM generate_series(1, 3000) g;`));
      const { filePath } = await engine.backup(out, { format: 'PLAIN_SQL' });
      await engine.restore(filePath, target);
      const n = await pgAdmin(target, async (c) =>
        (await c.query("SELECT count(*)::int AS n FROM docs WHERE convert_from(lo_get(blob), 'UTF8') = 'doc ' || id")).rows[0].n);
      expect(n).toBe(3000);
    } finally {
      await pgDropDb(db);
      await pgDropDb(target);
    }
  }, 60_000);

  it('a role missing on the target fails the restore and changes nothing', async () => {
    const gone = uniq('e2e_rst_gone');
    const db = uniq('e2e_rst_gone_src');
    await pgAdmin('postgres', (c) => c.query(`CREATE ROLE "${gone}"`));
    await pgCreateDb(db);
    const engine = engineFactory(engineConfig('POSTGRESQL', PG!, db));
    let file: string;
    try {
      await pgAdmin(db, (c) => c.query(`CREATE TABLE public.t (id int); ALTER TABLE public.t OWNER TO "${gone}"; INSERT INTO public.t VALUES (1);`));
      file = (await engine.backup(out, { format: 'PLAIN_SQL' })).filePath;
    } finally {
      await pgDropDb(db);
      await pgAdmin('postgres', (c) => c.query(`DROP ROLE "${gone}"`));
    }
    const target = uniq('e2e_rst_dst');
    await pgCreateDb(target);
    try {
      await expect(engine.restore(file, target)).rejects.toThrow(new RegExp(`nothing was changed.*role "${gone}" does not exist.*Create it first`, 's'));
      const tables = await pgAdmin(target, async (c) => (await c.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'")).rows[0].n);
      expect(tables).toBe(0);
    } finally {
      await pgDropDb(target);
    }
  });

  it('a truncated backup fails the restore and changes nothing', async () => {
    const engine = engineFactory(cfg);
    const { filePath } = await engine.backup(out, { format: 'PLAIN_SQL' });
    const text = fs.readFileSync(filePath, 'latin1');
    const cut = `${filePath}.cut.sql`;
    fs.writeFileSync(cut, text.slice(0, text.indexOf('\\.\n', text.indexOf('COPY public.domained'))), 'latin1');
    const target = uniq('e2e_rst_dst');
    await pgCreateDb(target);
    try {
      await expect(engine.restore(cut, target)).rejects.toThrow(/incomplete/);
      const tables = await pgAdmin(target, async (c) => (await c.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'")).rows[0].n);
      expect(tables).toBe(0);
    } finally {
      await pgDropDb(target);
    }
  });

  it('psql commands in a plain backup are refused', async () => {
    const marker = `${out}/shell-ran`;
    const file = `${out}/with-command.sql`;
    fs.writeFileSync(file, `CREATE TABLE public.t (id int);\n\\! touch ${marker}\n`);
    const target = uniq('e2e_rst_dst');
    await pgCreateDb(target);
    try {
      await expect(engineFactory(cfg).restore(file, target)).rejects.toThrow(/psql command/);
      expect(fs.existsSync(marker)).toBe(false);
      const tables = await pgAdmin(target, async (c) => (await c.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'")).rows[0].n);
      expect(tables).toBe(0);
    } finally {
      await pgDropDb(target);
    }
  });

  it('a plain backup restored over existing tables fails and leaves them as they were', async () => {
    const engine = engineFactory(cfg);
    const { filePath } = await engine.backup(out, { format: 'PLAIN_SQL' });
    const target = uniq('e2e_rst_dst');
    await pgCreateDb(target);
    try {
      await engine.restore(filePath, target);
      const before = await pgFingerprint(target);
      await expect(engine.restore(filePath, target)).rejects.toThrow(/already exists.*restore into an empty database/s);
      expect(await pgFingerprint(target)).toEqual(before);
    } finally {
      await pgDropDb(target);
    }
  });
});

describe.skipIf(!MARIADB)('MariaDB / MySQL backup and restore', () => {
  const source = uniq('e2e_my_src');
  const out = tmpDir();
  let expected: Record<string, string>;

  beforeAll(async () => {
    await seedMariaDB(source);
    expected = await myFingerprint(source);
  });
  afterAll(async () => {
    await myAdmin((c) => c.query(`DROP DATABASE IF EXISTS \`${source}\``));
    fs.rmSync(out, { recursive: true, force: true });
  });

  it('seeded the fixture', () => {
    expect(expected.customers).toMatch(new RegExp(`^${BIG}:`));
    expect(expected['@routines']).toBe('customer_count');
    expect(expected['@triggers']).toBe('orders_touch');
  });

  // MYSQL uses `mysqldump`/`mysql`, MARIADB uses `mariadb-dump`/`mysql`
  for (const type of ['MARIADB', 'MYSQL'] as const) {
    it.each<BackupFormat>(['COMPRESSED_SQL', 'PLAIN_SQL'])(`${type} %s backup restores to an identical database`, async (format) => {
      const engine = engineFactory(engineConfig(type, MARIADB!, source));
      expect((await engine.testConnection()).success).toBe(true);
      const sizes: number[] = [];
      const backup = await engine.backup(out, { format, onBytes: (n) => sizes.push(n) });
      expect(backup.fileName).toMatch(format === 'PLAIN_SQL' ? /\.sql$/ : /\.sql\.gz$/);
      expect(sizes.at(-1)).toBe(backup.fileSize);

      const target = uniq('e2e_my_rst');
      await engine.createDatabase(target);
      try {
        const read: number[] = [];
        await engine.restore(backup.filePath, target, { onBytes: (n) => read.push(n) });
        expect(await myFingerprint(target)).toEqual(expected);
        // Restore progress ends on the whole file having been read
        expect(read.at(-1)).toBe(backup.fileSize);
        const counts = await engine.countAllTables(target);
        expect(counts.rows).toBe(BigInt(BIG * 2));
      } finally {
        await engine.dropDatabase(target);
      }
    });
  }

  // Protocol compression changes only how the bytes travel: the dump and the
  // restored database must be identical to the uncompressed case
  for (const type of ['MARIADB', 'MYSQL'] as const) {
    it(`${type} backup with compressTraffic restores to an identical database`, async () => {
      const engine = engineFactory(engineConfig(type, MARIADB!, source, { compressTraffic: true }));
      expect((await engine.testConnection()).success).toBe(true);
      const backup = await engine.backup(out, { format: 'COMPRESSED_SQL' });

      const target = uniq('e2e_my_cmp');
      await engine.createDatabase(target);
      try {
        await engine.restore(backup.filePath, target);
        expect(await myFingerprint(target)).toEqual(expected);
        expect((await engine.countAllTables(target)).rows).toBe(BigInt(BIG * 2));
      } finally {
        await engine.dropDatabase(target);
      }
    });
  }

  it('a wrong password fails the backup', async () => {
    const engine = engineFactory(engineConfig('MARIADB', MARIADB!, source, { password: 'nope' }));
    await expect(engine.backup(out, { format: 'PLAIN_SQL' })).rejects.toThrow(/Access denied/);
  });
});
