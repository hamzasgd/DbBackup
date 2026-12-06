import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { runMigration } from '../../services/migrations';
import { engineFactory } from '../../services/engines/engine.factory';
import { PG, MARIADB, uniq, engineConfig, pgCreateDb, pgDropDb, pgFingerprint, pgAdmin, myAdmin, myFingerprint } from './helpers';
import { seedPostgres, seedMariaDB, BIG } from './seed';

describe.skipIf(!PG)('PostgreSQL → PostgreSQL migration', () => {
  const source = uniq('e2e_mig_src');
  let expected: Record<string, string>;
  const cfg = (db: string) => engineConfig('POSTGRESQL', PG!, db);

  beforeAll(async () => {
    await pgCreateDb(source);
    await seedPostgres(source);
    expected = await pgFingerprint(source);
  });
  afterAll(() => pgDropDb(source));

  async function withTarget(fn: (db: string) => Promise<void>): Promise<void> {
    const db = uniq('e2e_mig_dst');
    await pgCreateDb(db);
    try {
      await fn(db);
    } finally {
      await pgDropDb(db);
    }
  }

  it('empty target: copies the whole schema (types, sequences, views, functions, triggers) and all data', async () => {
    await withTarget(async (db) => {
      const progress: number[] = [];
      const r = await runMigration(cfg(source), cfg(db), { onProgress: (p) => progress.push(p.progress) });
      expect(r.rowsMigrated).toBe(-1);
      expect(progress.at(-1)).toBe(100);
      expect(await pgFingerprint(db)).toEqual(expected);
      await pgAdmin(db, async (c) => {
        const { rows: [o] } = await c.query('INSERT INTO orders (customer_id) VALUES (1) RETURNING id, note');
        expect(Number(o.id)).toBe(BIG + 1); // identity sequence value came along
        expect(o.note).toBe('auto');
        expect((await c.query('SELECT count(*)::int AS n FROM big_spenders')).rows[0].n).toBeGreaterThan(0);
      });
    });
  });

  // Same definitions the source has, created by hand on the target
  const CUSTOMERS_DDL = `
    CREATE TYPE mood AS ENUM ('happy', 'sad', 'meh');
    CREATE TABLE customers (id serial PRIMARY KEY, name text NOT NULL, email text UNIQUE, mood mood, tags text[], profile jsonb,
      avatar bytea, balance numeric(12,2), active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT '2026-01-01T00:00:00Z');`;

  it('target with some tables already: creates only the missing ones (incl. a new schema), then copies the data', async () => {
    await withTarget(async (db) => {
      await pgAdmin(db, (c) => c.query(`${CUSTOMERS_DDL}
        CREATE FUNCTION touch_note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.note := coalesce(NEW.note, 'auto'); RETURN NEW; END $$;`));
      await runMigration(cfg(source), cfg(db), {});
      expect(await pgFingerprint(db)).toEqual(expected);
      await pgAdmin(db, async (c) => {
        const { rows: [o] } = await c.query('INSERT INTO orders (customer_id) VALUES (1) RETURNING note');
        expect(o.note).toBe('auto'); // the missing table came with its trigger
      });
    });
  });

  it('a missing table that needs an object the target lacks fails with an explanation', async () => {
    await withTarget(async (db) => {
      await pgAdmin(db, (c) => c.query(CUSTOMERS_DDL)); // no touch_note() function, which orders' trigger needs
      await expect(runMigration(cfg(source), cfg(db), {})).rejects.toThrow(/Could not create the missing tables .*public\.orders.*only copied when the target database is empty/s);
      // The trigger is only created after the rows, but it is checked first: no row was copied
      const n = await pgAdmin(db, async (c) => (await c.query('SELECT count(*)::int AS n FROM customers')).rows[0].n);
      expect(n).toBe(0);
    });
  });

  it('selected tables only', async () => {
    await withTarget(async (db) => {
      await runMigration(cfg(source), cfg(db), { tables: ['Weird Table', 'reporting.daily'] });
      const fp = await pgFingerprint(db);
      expect(Object.keys(fp).sort()).toEqual(['public.Weird Table', 'reporting.daily']);
      expect(fp['public.Weird Table']).toBe(expected['public.Weird Table']);
      expect(fp['reporting.daily']).toBe(expected['reporting.daily']);
    });
  });

  it('existing rows on the target stop the migration with an error instead of mixing data', async () => {
    await withTarget(async (db) => {
      await runMigration(cfg(source), cfg(db), { tables: ['Weird Table', 'reporting.daily'] });
      await expect(runMigration(cfg(source), cfg(db), { tables: ['reporting.daily'] })).rejects.toThrow(/duplicate key/);
    });
  });

  it('unknown selected tables are reported', async () => {
    await withTarget(async (db) => {
      await expect(runMigration(cfg(source), cfg(db), { tables: ['nope'] })).rejects.toThrow(/None of the selected tables exist/);
    });
  });

  it.each([false, true])('code written by a less privileged source role does not run with the target credential (target owns objects: %s)', async (targetOwnsObjects) => {
    // The source objects belong to an ordinary role (like an application's own role). By default
    // they keep that owner on the target; with targetOwnsObjects the target credential (a superuser
    // here) owns them, and copied SECURITY DEFINER functions are then not executable by PUBLIC.
    // Either way, a trigger must not fire during the data load.
    const owner = uniq('e2e_mig_owner');
    const outsider = uniq('e2e_mig_outsider');
    const src = uniq('e2e_mig_src_role');
    await pgAdmin('postgres', (c) => c.query(`CREATE ROLE "${owner}"; CREATE ROLE "${outsider}";`));
    await pgCreateDb(src);
    try {
      await pgAdmin(src, (c) => c.query(`
        ALTER DATABASE "${src}" OWNER TO "${owner}";
        SET ROLE "${owner}";
        CREATE TABLE items (id int PRIMARY KEY, v text);
        INSERT INTO items VALUES (1, 'a'), (2, 'b'), (3, 'c');
        CREATE TABLE hook_log (who text NOT NULL);
        CREATE FUNCTION items_hook() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN INSERT INTO public.hook_log VALUES (current_user); RETURN NEW; END $$;
        CREATE TRIGGER items_hook AFTER INSERT ON items FOR EACH ROW EXECUTE FUNCTION items_hook();
        CREATE FUNCTION whoami() RETURNS text LANGUAGE sql SECURITY DEFINER AS 'SELECT current_user::text';
        CREATE FUNCTION open_whoami() RETURNS text LANGUAGE sql SECURITY DEFINER AS 'SELECT current_user::text';
        REVOKE EXECUTE ON FUNCTION whoami() FROM PUBLIC;`));

      await withTarget(async (db) => {
        await runMigration(cfg(src), cfg(db), { targetOwnsObjects });
        await pgAdmin(db, async (c) => {
          const count = async (table: string) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
          expect(await count('items')).toBe(3);
          expect(await count('hook_log')).toBe(0); // the trigger did not fire while the rows were loaded...
          await c.query(`INSERT INTO items VALUES (4, 'd')`);
          expect(await count('hook_log')).toBe(1); // ...but it was copied and works for new rows
          const may = async (fn: string) =>
            (await c.query(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, [outsider, fn])).rows[0].ok;
          expect(await may('whoami()')).toBe(false); // other roles cannot call the definer function
          const { rows: [t] } = await c.query("SELECT tableowner FROM pg_tables WHERE tablename = 'items'");
          const { rows: [w] } = await c.query('SELECT whoami() AS who');
          if (targetOwnsObjects) {
            expect(t.tableowner).toBe('postgres');
            expect(await may('open_whoami()')).toBe(false); // copied without its PUBLIC EXECUTE
          } else {
            expect(t.tableowner).toBe(owner);
            expect(w.who).toBe(owner); // runs as its source owner
            expect(await may('open_whoami()')).toBe(true); // privileges as on the source
          }
        });
      });
    } finally {
      await pgDropDb(src);
      await pgAdmin('postgres', (c) => c.query(`DROP ROLE IF EXISTS "${owner}"; DROP ROLE IF EXISTS "${outsider}";`));
    }
  });
});

describe.skipIf(!PG)('PostgreSQL → PostgreSQL migration: code in the source database', () => {
  // The source objects belong to an ordinary role. Its functions try to become the login
  // that runs the migration on the target (a superuser here) and record who they ran as.
  const owner = uniq('e2e_mig_owner');
  const planted = uniq('e2e_mig_planted');
  const source = uniq('e2e_mig_src_code');
  const cfg = (db: string) => engineConfig('POSTGRESQL', PG!, db);

  beforeAll(async () => {
    await pgAdmin('postgres', (c) => c.query(`CREATE ROLE "${owner}" LOGIN PASSWORD 'pw'`));
    await pgCreateDb(source);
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
      -- Built after the data, by PostgreSQL itself as the table owner
      CREATE INDEX checked_probe ON public.checked ((public.probe_immutable('index' || id)));
      CREATE MATERIALIZED VIEW public.probed_view AS SELECT public.probe('view') AS ok;
      CREATE TABLE public.docs (id int, blob oid);
      INSERT INTO public.docs VALUES (1, lo_from_bytea(0, '\\x00ff10'::bytea));
      TRUNCATE public.ran_as;`), { user: owner, password: 'pw' });
  });
  afterAll(async () => {
    await pgDropDb(source);
    await pgAdmin('postgres', (c) => c.query(`DROP ROLE IF EXISTS "${owner}"; DROP ROLE IF EXISTS ${planted};`));
  });

  it('runs as the owner of the objects, not as the target login', async () => {
    const db = uniq('e2e_mig_dst');
    await pgCreateDb(db);
    try {
      await runMigration(cfg(source), cfg(db), {});
      await pgAdmin(db, async (c) => {
        const { rows } = await c.query('SELECT what, who, superuser FROM ran_as ORDER BY what');
        // Each kind of code ran during the migration...
        expect([...new Set(rows.map((r) => r.what))].sort()).toEqual(['added check', 'check', 'domain', 'generated1', 'index1', 'index2', 'view']);
        // ...only ever as the owner
        for (const r of rows) expect({ who: r.who, superuser: r.superuser }).toEqual({ who: owner, superuser: false });
        const count = async (t: string) => (await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n;
        expect([await count('checked'), await count('domained'), await count('computed'), await count('looped')]).toEqual([2, 1, 1, 1]);
        const { rows: owners } = await c.query(`SELECT DISTINCT pg_get_userbyid(relowner) AS own FROM pg_class
          WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'm')`);
        expect(owners).toEqual([{ own: owner }]); // the source owners were kept
        const { rows: [lo] } = await c.query(`SELECT encode(lo_get(blob), 'hex') AS h, pg_get_userbyid(m.lomowner) AS own
          FROM docs JOIN pg_largeobject_metadata m ON m.oid = docs.blob`);
        expect(lo).toEqual({ h: '00ff10', own: owner });
      });
      const roles = await pgAdmin('postgres', async (c) => (await c.query('SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1', [planted])).rows[0].n);
      expect(roles).toBe(0);
    } finally {
      await pgDropDb(db);
    }
  });

  it('a target login that may not create objects for the source owners fails and changes nothing, unless it takes them over', async () => {
    const app = uniq('e2e_mig_app');
    const db = uniq('e2e_mig_dst');
    await pgAdmin('postgres', (c) => c.query(`CREATE ROLE "${app}" LOGIN PASSWORD 'pw'`));
    await pgCreateDb(db);
    try {
      await pgAdmin(db, (c) => c.query(`ALTER DATABASE "${db}" OWNER TO "${app}"`));
      const target = { ...cfg(db), username: app, password: 'pw' };
      await expect(runMigration(cfg(source), target, {})).rejects.toThrow(
        new RegExp(`nothing was changed on the target.*"${owner}".*Give copied objects to the target login`, 's'));
      const tables = await pgAdmin(db, async (c) => (await c.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'")).rows[0].n);
      expect(tables).toBe(0);

      // Opted in: everything belongs to the target login, whose rights the copied code then has
      await runMigration(cfg(source), target, { targetOwnsObjects: true });
      await pgAdmin(db, async (c) => {
        const { rows } = await c.query("SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = 'public'");
        expect(rows).toEqual([{ tableowner: app }]);
        expect((await c.query('SELECT count(*)::int AS n FROM checked')).rows[0].n).toBe(2);
      });
    } finally {
      await pgDropDb(db);
      await pgAdmin('postgres', (c) => c.query(`DROP ROLE "${app}"`));
    }
  });
});

describe.skipIf(!MARIADB)('MariaDB → MariaDB migration', () => {
  const source = uniq('e2e_mymig_src');
  let expected: Record<string, string>;
  const cfg = (db: string, type: 'MARIADB' | 'MYSQL' = 'MARIADB') => engineConfig(type, MARIADB!, db);

  beforeAll(async () => {
    await seedMariaDB(source);
    expected = await myFingerprint(source);
  });
  afterAll(() => myAdmin((c) => c.query(`DROP DATABASE IF EXISTS \`${source}\``)));

  it('copies schema, routines, triggers and data (password via MYSQL_PWD, not argv)', async () => {
    const target = uniq('e2e_mymig_dst');
    await engineFactory(cfg(source)).createDatabase(target);
    try {
      await runMigration(cfg(source), cfg(target), {});
      expect(await myFingerprint(target)).toEqual(expected);
    } finally {
      await engineFactory(cfg(source)).dropDatabase(target);
    }
  });

  it('a wrong source password fails the migration (the dump error is not swallowed)', async () => {
    const target = uniq('e2e_mymig_dst');
    await engineFactory(cfg(source)).createDatabase(target);
    try {
      await expect(runMigration({ ...cfg(source), password: 'bad' }, cfg(target), {})).rejects.toThrow(/Access denied/);
    } finally {
      await engineFactory(cfg(source)).dropDatabase(target);
    }
  });
});
