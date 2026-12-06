import crypto from 'crypto';
import { Pool } from 'pg';
import { ConnectionConfig } from '../../engines/base.engine';
import { getEngineHostPort } from '../utils/engine-host';
import { TableMeta, MigrationOptions } from '../types/migration.types';
import { TlsFiles, nodeTlsOptions, pgCliTls } from '../../engines/tls';
import { cliEnv } from '../../engines/cli-safety';
import { runGuardedPsql, type ScriptPart } from '../../engines/pg-guarded-psql';
import { logger } from '../../../config/logger';

/**
 * Get table metadata from PostgreSQL database.
 */
export async function getPGTableMeta(pool: Pool, tables: string[]): Promise<TableMeta[]> {
  const result: TableMeta[] = [];
  for (const table of tables) {
    const { rows: pkRows } = await pool.query(
      `SELECT kcu.column_name FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
       WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public' AND tc.table_name = $1`,
      [table]
    );
    const pkSet = new Set(pkRows.map((r) => r.column_name as string));

    const { rows: colRows } = await pool.query(
      `SELECT column_name, data_type, udt_name, character_maximum_length, numeric_precision, numeric_scale, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
      [table]
    );
    result.push({
      name: table,
      columns: colRows.map((c) => {
        let type = c.data_type as string;
        let length: number | undefined;
        if (type === 'character varying' && c.character_maximum_length) {
          type = `varchar(${c.character_maximum_length})`;
          length = c.character_maximum_length as number;
        } else if (type === 'character' && c.character_maximum_length) {
          type = `char(${c.character_maximum_length})`;
          length = c.character_maximum_length as number;
        } else if (type === 'numeric' || type === 'decimal') {
          const precision = c.numeric_precision as number | null;
          const scale = c.numeric_scale as number | null;
          if (precision !== null) {
            type = scale !== null ? `decimal(${precision},${scale})` : `decimal(${precision})`;
          }
        }
        if (type === 'USER-DEFINED') type = c.udt_name as string;
        return {
          name: c.column_name as string,
          type,
          nullable: c.is_nullable === 'YES',
          isPrimaryKey: pkSet.has(c.column_name as string),
          extra: '',
          length,
        };
      }),
    });
  }
  return result;
}

interface PgSide {
  conn: string[];
  env: NodeJS.ProcessEnv;
  pool: () => Pool;
}

function pgSide(cfg: ConnectionConfig, ref: { host: string; port: number }, files: TlsFiles): PgSide {
  const tls = pgCliTls(cfg, ref.host, files);
  return {
    // Passwords and TLS settings go through the environment, never argv (argv is visible in `ps`)
    conn: ['-h', tls.host, '-p', String(ref.port), '-U', cfg.username, '-d', cfg.database, '--no-password'],
    // Minimal environment: none of the app's own secrets reach pg_dump / psql
    env: cliEnv({ PGPASSWORD: cfg.password || undefined, ...tls.env }),
    pool: () => new Pool({
      host: ref.host, port: ref.port, user: cfg.username, password: cfg.password ?? undefined,
      database: cfg.database, ssl: nodeTlsOptions(cfg), max: 1, connectionTimeoutMillis: 15000,
    }),
  };
}

interface QualifiedTable { schema: string; name: string }

async function listUserTables(side: PgSide): Promise<QualifiedTable[]> {
  const pool = side.pool();
  try {
    const { rows } = await pool.query(
      `SELECT n.nspname AS schema, c.relname AS name
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p')
          AND NOT c.relispartition
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND n.nspname NOT LIKE 'pg_toast%'
          AND n.nspname NOT LIKE 'pg_temp%'`,
    );
    return rows as QualifiedTable[];
  } finally {
    await pool.end();
  }
}

const quoteIdent = (v: string) => `"${v.replace(/"/g, '""')}"`;

/** Exact-match pattern for pg_dump -t (double quotes disable pattern characters and keep case). */
function tablePattern(t: QualifiedTable): string {
  return `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`;
}

/**
 * Schemas of the tables to create that the target lacks: CREATE SCHEMA statements
 * (pg_dump -t leaves them out). With `keepOwners`, each gets its source owner and
 * USAGE / CREATE grants, which the roles owning objects in it need. The statements
 * are built here from plain names: SQL text from the source server is never run.
 */
async function missingSchemasSql(source: PgSide, target: PgSide, schemas: string[], keepOwners: boolean): Promise<string> {
  if (schemas.length === 0) return '';
  const pool = target.pool();
  let absent: string[];
  try {
    const { rows } = await pool.query('SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = ANY($1)', [schemas]);
    const present = new Set(rows.map((r) => r.nspname as string));
    absent = schemas.filter((s) => !present.has(s));
  } finally {
    await pool.end();
  }
  if (absent.length === 0) return '';
  if (!keepOwners) return absent.map((s) => `CREATE SCHEMA ${quoteIdent(s)};\n`).join('');

  const src = source.pool();
  try {
    const { rows } = await src.query(
      `SELECT n.nspname AS schema, pg_catalog.pg_get_userbyid(n.nspowner) AS owner,
              (SELECT COALESCE(pg_catalog.json_agg(pg_catalog.json_build_object(
                        'grantee', CASE WHEN a.grantee = 0 THEN NULL ELSE pg_catalog.pg_get_userbyid(a.grantee) END,
                        'privilege', a.privilege_type, 'grantable', a.is_grantable)), '[]')
                 FROM pg_catalog.aclexplode(n.nspacl) a) AS grants
         FROM pg_catalog.pg_namespace n WHERE n.nspname = ANY($1)`,
      [absent],
    );
    return rows.map((r) => {
      const schema = quoteIdent(r.schema as string);
      const grants = (r.grants as { grantee: string | null; privilege: string; grantable: boolean }[])
        .filter((g) => g.privilege === 'USAGE' || g.privilege === 'CREATE')
        .map((g) => `GRANT ${g.privilege} ON SCHEMA ${schema} TO ${g.grantee === null ? 'PUBLIC' : quoteIdent(g.grantee)}` +
          `${g.grantable ? ' WITH GRANT OPTION' : ''};\n`);
      return `CREATE SCHEMA ${schema} AUTHORIZATION ${quoteIdent(r.owner as string)};\n${grants.join('')}`;
    }).join('');
  } finally {
    await src.end();
  }
}

/**
 * With the target login owning the copied objects: copied SECURITY DEFINER routines
 * lose PUBLIC EXECUTE (--no-privileges gives them the default PUBLIC EXECUTE), so other
 * roles on the target cannot run them with the target login's rights. `before` notes
 * the routines that exist before the copy; `after` revokes on the new ones and prints
 * their signatures for the log.
 */
function definerSql(id: string, tag: string) {
  const known = `pg_temp.dbbk_${id}_definers`;
  const copied = `pg_temp.dbbk_${id}_copied`;
  return {
    before: `CREATE TEMP TABLE dbbk_${id}_definers AS SELECT p.oid FROM pg_catalog.pg_proc p WHERE p.prosecdef;\n`,
    after: `SELECT pg_catalog.set_config('search_path', '', false);
CREATE TEMP TABLE dbbk_${id}_copied AS
  SELECT p.oid::pg_catalog.regprocedure::pg_catalog.text AS sig
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
   WHERE p.prosecdef
     AND n.nspname OPERATOR(pg_catalog.<>) ALL (ARRAY['pg_catalog', 'information_schema']::pg_catalog.name[])
     AND NOT EXISTS (SELECT 1 FROM ${known} k WHERE k.oid OPERATOR(pg_catalog.=) p.oid)
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                      WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass
                        AND d.objid OPERATOR(pg_catalog.=) p.oid AND d.deptype OPERATOR(pg_catalog.=) 'e');
DO $dbbk$
DECLARE
  v_sig pg_catalog.text;
BEGIN
  FOR v_sig IN SELECT c.sig FROM ${copied} c LOOP
    -- regprocedure output with an empty search_path: qualified and quoted for SQL
    EXECUTE 'REVOKE EXECUTE ON ROUTINE ' OPERATOR(pg_catalog.||) v_sig OPERATOR(pg_catalog.||) ' FROM PUBLIC';
  END LOOP;
END
$dbbk$;
SELECT '${tag} definer ' OPERATOR(pg_catalog.||) pg_catalog.encode(pg_catalog.convert_to(c.sig, 'UTF8'), 'hex') FROM ${copied} c;
DROP TABLE ${known}, ${copied};
`,
  };
}

/** psql's error output for a failed migration, with what to do for the usual causes. */
function migrationErrorText(stderr: string, code: number | null, keepOwners: boolean): string {
  const text = stderr.trim() || `psql exit code ${code}`;
  const optOut = 'or turn on "Give copied objects to the target login" for this migration';
  const hints: string[] = [];
  const role = /role "([^"]+)" does not exist/.exec(text);
  if (role) {
    hints.push(keepOwners
      ? `The copied objects keep their source owners, and role "${role[1]}" does not exist on the target server. Create it there first, ${optOut}.`
      : `Role "${role[1]}" does not exist on the target server: create it there first.`);
  }
  if (keepOwners && /must be (?:a )?member of role|must be able to SET ROLE|must be owner of/.test(text)) {
    hints.push(`The copied objects keep their source owners: use a target login that is a superuser or a member of those roles, ${optOut}.`);
  }
  if (keepOwners && /permission denied for schema/.test(text)) {
    hints.push('Without superuser rights, the roles that own the copied objects need CREATE on their schemas on the target ' +
      `before the migration (the copy only grants it at the end of the schema): grant it there first, ${optOut}.`);
  }
  if (/permission denied to create temporary tables/.test(text)) {
    hints.push('The migration needs the TEMPORARY privilege on the target database.');
  }
  if (/max_locks_per_transaction/.test(text)) {
    hints.push('The migration runs in one transaction, which locks every table it creates: raise max_locks_per_transaction on the target server.');
  }
  return `${text}${hints.length ? `\n${hints.join('\n')}` : ''}`;
}

/**
 * Migrate PostgreSQL to PostgreSQL: pg_dump on the source, psql on the target.
 *
 * Everything runs in one psql session and one transaction (see runGuardedPsql), so a
 * failed migration leaves the target as it was:
 *
 * 1. Pre-data: tables missing on the target are created first. An empty target gets
 *    the full source schema (types, sequences, functions); a target that already has
 *    some tables gets only the missing ones.
 * 2. Data, as COPY. The copied triggers do not exist yet, so they do not fire on the
 *    copied rows. Existing rows on the target are not removed, so duplicate keys stop
 *    the migration with an error instead of mixing data.
 * 3. Post-data: indexes, constraints and triggers.
 *
 * Ownership. By default the copied objects keep their source owners and privileges,
 * like a restore: PostgreSQL runs index expressions, materialized views, constraint
 * checks and SECURITY DEFINER functions as the owner, and PgRestoreGuard loads rows and
 * adds CHECK constraints as the owner too, so code written by a source role runs as
 * that role, never as the target login (often a superuser). The roles must exist on
 * the target. With `targetOwnsObjects` the target login owns everything (pg_dump
 * --no-owner --no-privileges): no roles are needed, but code written by any source
 * role then runs with the target login's rights, during the migration and later.
 * Only copied SECURITY DEFINER routines are held back then (no PUBLIC EXECUTE).
 *
 * The guard also refuses psql commands in pg_dump's output. The target still trusts
 * the source server itself: the SQL pg_dump prints comes from it.
 */
export async function migratePG2PG(
  src: ConnectionConfig,
  dst: ConnectionConfig,
  opts: MigrationOptions
): Promise<{ rowsMigrated: number }> {
  const srcRef = await getEngineHostPort(src);
  const dstRef = await getEngineHostPort(dst);
  // One set of TLS files per side: the names are fixed (ca.crt, client.key)
  const srcFiles = new TlsFiles();
  const dstFiles = new TlsFiles();

  try {
    const source = pgSide(src, srcRef, srcFiles);
    const target = pgSide(dst, dstRef, dstFiles);
    const keepOwners = !opts.targetOwnsObjects;

    // ── which tables
    const sourceTables = await listUserTables(source);
    const wanted = opts.tables?.length
      ? sourceTables.filter((t) => opts.tables!.includes(t.name) || opts.tables!.includes(`${t.schema}.${t.name}`))
      : sourceTables;
    if (opts.tables?.length && wanted.length === 0) {
      throw new Error(`None of the selected tables exist in the source database: ${opts.tables.join(', ')}`);
    }
    const selectArgs = opts.tables?.length ? wanted.flatMap((t) => ['-t', tablePattern(t)]) : [];

    const targetTables = await listUserTables(target);
    const existing = new Set(targetTables.map((t) => `${t.schema}.${t.name}`));
    const missing = wanted.filter((t) => !existing.has(`${t.schema}.${t.name}`));
    // Empty target: the whole schema, including types, functions and sequences.
    // Partly populated target: only the missing tables.
    const fullCopy = targetTables.length === 0 && !opts.tables?.length;
    const ownership = keepOwners ? [] : ['--no-owner', '--no-privileges'];
    const objectArgs = fullCopy ? [] : missing.flatMap((t) => ['-t', tablePattern(t)]);

    // Lines psql prints for this migration (other query results are ignored)
    const id = crypto.randomBytes(8).toString('hex');
    const tag = `dbbk-${id}`;
    let step = '';
    const definers: string[] = [];
    const progress = (name: string, value: number, currentTable: string): ScriptPart => ({
      sql: `SELECT '${tag} step ${name}';\n`,
      onStart: () => opts.onProgress?.({ currentTable, tablesCompleted: 0, tableCount: wanted.length, rowsMigrated: 0, progress: value }),
    });
    const dump = (label: string, args: string[]): ScriptPart => ({
      program: { cmd: 'pg_dump', args: [...source.conn, ...args], env: source.env },
      failed: (stderr, code) => `${label}: pg_dump failed: ${stderr.trim() || `exit code ${code}`}`,
    });

    const parts: ScriptPart[] = [];
    if (missing.length > 0) {
      const schemas = fullCopy ? '' : await missingSchemasSql(source, target, [...new Set(missing.map((t) => t.schema))], keepOwners);
      const definer = definerSql(id, tag);
      parts.push({ sql: `SET client_encoding = 'UTF8';\n${schemas}${keepOwners ? '' : definer.before}` });
      parts.push(progress('schema', 10, `Creating ${missing.length} missing table(s) on the target...`));
      // Large objects come with the data (a data-only dump creates them too)
      parts.push(dump('Schema copy', ['--section=pre-data', '-B', ...ownership, ...objectArgs]));
      if (!keepOwners) parts.push({ sql: definer.after });
    }
    parts.push(progress('data', 30, 'Copying data (pg_dump pipe)...'));
    parts.push(dump('Data copy', ['--data-only', ...ownership, ...selectArgs]));
    if (missing.length > 0) {
      parts.push(progress('post-data', 90, 'Creating indexes, constraints and triggers...'));
      parts.push(dump('Indexes, constraints and triggers', ['--section=post-data', ...ownership, ...objectArgs]));
    }

    await runGuardedPsql({
      conn: target.conn,
      env: target.env,
      parts,
      onLine: (line) => {
        if (!line.startsWith(`${tag} `)) return;
        const [kind, value = ''] = line.slice(tag.length + 1).split(' ');
        if (kind === 'step') step = value;
        else if (kind === 'definer') definers.push(Buffer.from(value, 'hex').toString('utf8'));
      },
      failed: (stderr, code) => {
        const text = migrationErrorText(stderr, code, keepOwners);
        if (!fullCopy && (step === 'schema' || step === 'post-data')) {
          // pg_dump -t copies tables, their indexes, constraints and triggers, but not the
          // types or functions they use; those must already exist on the target.
          return new Error(
            `Could not create the missing tables (${missing.map((t) => `${t.schema}.${t.name}`).join(', ')}) on the target, ` +
            `nothing was changed: ${text}\n` +
            'Types, functions and other objects these tables use are only copied when the target database is empty. ' +
            'Migrate into an empty database, or create those objects on the target first.',
          );
        }
        return new Error(`Migration failed, nothing was changed on the target: ${text}`);
      },
    });

    if (definers.length > 0) {
      logger.warn(
        `PostgreSQL migration: ${definers.length} SECURITY DEFINER routine(s) were copied without PUBLIC EXECUTE; ` +
        `grant EXECUTE to the roles that need them: ${definers.join(', ')}`,
      );
    }
    opts.onProgress?.({
      currentTable: 'Finished',
      tablesCompleted: wanted.length,
      tableCount: wanted.length,
      rowsMigrated: -1,
      progress: 100,
    });
    return { rowsMigrated: -1 };
  } finally {
    srcFiles.cleanup();
    dstFiles.cleanup();
    if (srcRef.tunnel) srcRef.tunnel.close();
    if (dstRef.tunnel) dstRef.tunnel.close();
  }
}
