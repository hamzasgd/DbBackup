import { Pool } from 'pg';
import { ConnectionConfig } from '../../engines/base.engine';
import { getEngineHostPort } from '../utils/engine-host';
import { TableMeta, MigrationOptions } from '../types/migration.types';
import { TlsFiles, nodeTlsOptions, pgCliTls } from '../../engines/tls';
import { runPipe, type PipeSide } from '../utils/process-pipe';
import { cliEnv, psqlRestrictLine } from '../../engines/cli-safety';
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

/** Exact-match pattern for pg_dump -t (double quotes disable pattern characters and keep case). */
function tablePattern(t: QualifiedTable): string {
  const q = (v: string) => `"${v.replace(/"/g, '""')}"`;
  return `${q(t.schema)}.${q(t.name)}`;
}

/** SECURITY DEFINER functions and procedures outside system schemas and extensions: oid -> signature. */
async function definerRoutines(pool: Pool): Promise<Map<string, string>> {
  const { rows } = await pool.query(
    `SELECT p.oid::text AS oid, p.oid::regprocedure::text AS sig
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosecdef
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d
                         WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`,
  );
  return new Map(rows.map((r) => [r.oid as string, r.sig as string]));
}

/**
 * Migrate PostgreSQL to PostgreSQL using piped pg_dump -> psql.
 *
 * Objects are created with the target credential (--no-owner), which is often far more
 * privileged than the source roles that wrote them (a superuser on a fresh server). So
 * the copy follows pg_restore's section order and never runs source code on its behalf:
 *
 * 1. Pre-data: tables missing on the target are created first. An empty target gets
 *    the full source schema (types, sequences, functions); a target that already has
 *    some tables gets only the missing ones. Copied SECURITY DEFINER routines lose
 *    PUBLIC EXECUTE, so other target roles cannot call them as the target credential.
 * 2. Post-data (indexes, constraints, triggers) is checked in a transaction that is
 *    rolled back, so a missing dependency fails the migration before any row is copied.
 * 3. Data: a data-only dump of the selected tables (all when none selected). The copied
 *    triggers do not exist yet, so they do not fire on the copied rows. Existing rows on
 *    the target are not removed, so duplicate keys stop the migration with an error
 *    instead of mixing data.
 * 4. Post-data is applied.
 */
export async function migratePG2PG(
  src: ConnectionConfig,
  dst: ConnectionConfig,
  opts: MigrationOptions
): Promise<{ rowsMigrated: number }> {
  const srcRef = await getEngineHostPort(src);
  const dstRef = await getEngineHostPort(dst);
  const files = new TlsFiles();

  try {
    const source = pgSide(src, srcRef, files);
    const target = pgSide(dst, dstRef, files);
    // The source server controls what pg_dump prints: psql runs it in restricted mode
    // (no \! shell, \o files, \c servers). See psqlRestrictLine() for when the line is needed.
    // A dry run applies everything in one transaction and rolls it back.
    const psql = (dryRun = false): PipeSide => ({
      cmd: 'psql',
      args: [...target.conn, '-q', '-v', 'ON_ERROR_STOP=1'],
      env: target.env,
      stdinPrefix: psqlRestrictLine('psql', 'pg_dump') + (dryRun ? 'BEGIN;\n' : ''),
      stdinSuffix: dryRun ? '\nROLLBACK;\n' : undefined,
    });

    // ── which tables
    const sourceTables = await listUserTables(source);
    const wanted = opts.tables?.length
      ? sourceTables.filter((t) => opts.tables!.includes(t.name) || opts.tables!.includes(`${t.schema}.${t.name}`))
      : sourceTables;
    if (opts.tables?.length && wanted.length === 0) {
      throw new Error(`None of the selected tables exist in the source database: ${opts.tables.join(', ')}`);
    }
    const selectArgs = opts.tables?.length ? wanted.flatMap((t) => ['-t', tablePattern(t)]) : [];

    // ── schema: pre-data now, post-data (indexes, constraints, triggers) after the rows
    const targetTables = await listUserTables(target);
    const existing = new Set(targetTables.map((t) => `${t.schema}.${t.name}`));
    const missing = wanted.filter((t) => !existing.has(`${t.schema}.${t.name}`));
    // Empty target: the whole schema, including types, functions and sequences.
    // Partly populated target: only the missing tables.
    const fullCopy = targetTables.length === 0 && !opts.tables?.length;
    const objectDump = (section: 'pre-data' | 'post-data'): PipeSide => ({
      cmd: 'pg_dump',
      args: [
        ...source.conn, `--section=${section}`, '--no-owner', '--no-privileges',
        ...(fullCopy ? [] : missing.flatMap((t) => ['-t', tablePattern(t)])),
      ],
      env: source.env,
    });

    if (missing.length > 0) {
      opts.onProgress?.({
        currentTable: `Creating ${missing.length} missing table(s) on the target...`,
        tablesCompleted: 0, tableCount: wanted.length, rowsMigrated: 0, progress: 10,
      });
      if (fullCopy) {
        const pool = target.pool();
        try {
          const before = await definerRoutines(pool);
          await runPipe(objectDump('pre-data'), psql(), 'Schema copy');
          // --no-privileges leaves copied functions with the default PUBLIC EXECUTE, and
          // --no-owner makes the target credential their owner: any role on the target could
          // then run a copied SECURITY DEFINER routine with that credential's rights.
          const copied = [...(await definerRoutines(pool))].filter(([oid]) => !before.has(oid)).map(([, sig]) => sig);
          // sig is regprocedure output, which PostgreSQL quotes for use in SQL
          for (const sig of copied) await pool.query(`REVOKE EXECUTE ON ROUTINE ${sig} FROM PUBLIC`);
          if (copied.length > 0) {
            logger.warn(
              `PostgreSQL migration: ${copied.length} SECURITY DEFINER routine(s) were copied without PUBLIC EXECUTE; ` +
              `grant EXECUTE to the roles that need them: ${copied.join(', ')}`,
            );
          }
        } finally {
          await pool.end();
        }
        await runPipe(objectDump('post-data'), psql(true), 'Schema check');
      } else {
        // Schemas first; pg_dump -t omits CREATE SCHEMA
        const schemas = [...new Set(missing.map((t) => t.schema))];
        const pool = target.pool();
        try {
          for (const schema of schemas) await pool.query(`CREATE SCHEMA IF NOT EXISTS "${schema.replace(/"/g, '""')}"`);
        } finally {
          await pool.end();
        }
        try {
          await runPipe(objectDump('pre-data'), psql(), 'Schema copy');
          await runPipe(objectDump('post-data'), psql(true), 'Schema check');
        } catch (err) {
          // pg_dump -t copies tables, their indexes, constraints and triggers, but not the
          // types or functions they use; those must already exist on the target.
          throw new Error(
            `Could not create the missing tables (${missing.map((t) => `${t.schema}.${t.name}`).join(', ')}) on the target: ` +
            `${err instanceof Error ? err.message : String(err)}. ` +
            'Types, functions and other objects these tables use are only copied when the target database is empty. ' +
            'Migrate into an empty database, or create those objects on the target first.',
          );
        }
      }
    }

    // ── data
    opts.onProgress?.({
      currentTable: 'Copying data (pg_dump pipe)...',
      tablesCompleted: 0, tableCount: wanted.length, rowsMigrated: 0, progress: 30,
    });
    await runPipe(
      { cmd: 'pg_dump', args: [...source.conn, '--data-only', '--no-owner', '--rows-per-insert=1000', ...selectArgs], env: source.env },
      psql(),
      'Data copy',
    );

    if (missing.length > 0) {
      opts.onProgress?.({
        currentTable: 'Creating indexes, constraints and triggers...',
        tablesCompleted: 0, tableCount: wanted.length, rowsMigrated: 0, progress: 90,
      });
      await runPipe(objectDump('post-data'), psql(), 'Indexes, constraints and triggers');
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
    files.cleanup();
    if (srcRef.tunnel) srcRef.tunnel.close();
    if (dstRef.tunnel) dstRef.tunnel.close();
  }
}
