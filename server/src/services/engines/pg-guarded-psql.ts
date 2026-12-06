import { spawn, type ChildProcess } from 'child_process';
import { finished, type Readable } from 'stream';
import { PgRestoreGuard, TrustedSql } from './pg-restore-guard';
import { psqlRestrictKey } from './cli-safety';

/** A piece of the SQL script, run in order. `onStart` is called when its turn comes. */
export type ScriptPart = { onStart?: () => void } & (
  /** SQL written by this app, passed to psql as is */
  | { sql: string }
  /** A program that prints SQL (pg_dump, pg_restore), started when its turn comes */
  | {
      program: { cmd: string; args: string[]; env: NodeJS.ProcessEnv };
      /** Error message when it exits with another code than 0 */
      failed: (stderr: string, code: number | null) => string;
      started?: (child: ChildProcess) => void;
    }
  /** A stream of SQL (a backup file), opened when its turn comes */
  | { stream: () => Readable }
);

export interface GuardedPsqlOptions {
  /** psql connection arguments (-h, -p, -U, -d, --no-password) */
  conn: string[];
  /** psql environment: password and TLS settings */
  env: NodeJS.ProcessEnv;
  parts: ScriptPart[];
  /** Each line psql prints: query results, unaligned and without headers */
  onLine?: (line: string) => void;
  /** The error for a psql that failed, from what it printed on stderr */
  failed: (stderr: string, code: number | null) => Error;
}

const MAX_LINE = 64 * 1024;
const MAX_STDERR = 256 * 1024;

/**
 * Runs SQL from backups or pg_dump with psql, through PgRestoreGuard (see
 * pg-restore-guard.ts), in one transaction: COMMIT is sent only after every
 * part went through and every program exited with 0. On any failure psql is
 * killed before it sees the end of its input, so nothing is committed.
 */
export function runGuardedPsql(o: GuardedPsqlOptions): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const psql = spawn('psql', [...o.conn, '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-f', '-'], { env: o.env });
    const guard = new PgRestoreGuard({ restrictKey: psqlRestrictKey('psql') });
    const children = new Set<ChildProcess>();
    let current: Readable | null = null;
    let stderr = '';
    let settled = false;
    let committed = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      // psql must not see the end of its input: it would commit what it ran so far
      psql.kill('SIGKILL');
      for (const child of children) child.kill('SIGKILL');
      current?.destroy();
      guard.destroy();
      reject(err);
    };

    psql.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > MAX_STDERR) stderr = stderr.slice(-MAX_STDERR);
    });
    // Always read what psql prints: a full pipe would stop psql (and the restore with it)
    psql.stdout.setEncoding('utf8');
    let line = '';
    let longLine = false;
    psql.stdout.on('data', (text: string) => {
      if (!o.onLine) return;
      const lines = (line + text).split('\n');
      line = lines.pop()!;
      for (const l of lines) {
        if (!longLine) o.onLine(l);
        longLine = false;
      }
      if (line.length > MAX_LINE) {
        line = '';
        longLine = true; // not a line this app prints: skip it
      }
    });
    psql.stdin.on('error', () => undefined); // psql died early: reported by its exit code
    psql.on('error', fail);
    psql.on('close', (code: number | null) => {
      if (settled) return;
      if (code === 0 && committed) {
        settled = true;
        resolve();
      } else {
        fail(o.failed(stderr, code));
      }
    });

    guard.on('error', fail);
    guard.pipe(psql.stdin, { end: false });
    guard.on('end', () => {
      if (settled) return;
      committed = true;
      psql.stdin.end('COMMIT;\n');
    });

    const program = (part: Extract<ScriptPart, { program: unknown }>) => new Promise<void>((done, failed) => {
      const child = spawn(part.program.cmd, part.program.args, { env: part.program.env });
      children.add(child);
      let err = '';
      child.stderr!.on('data', (d: Buffer) => {
        err += d.toString();
        if (err.length > MAX_STDERR) err = err.slice(-MAX_STDERR);
      });
      child.on('error', failed);
      // 'close' comes after the end of its output, which is all in the guard by then
      child.on('close', (code: number | null) => {
        children.delete(child);
        if (code === 0) done();
        else failed(new Error(part.failed(err, code)));
      });
      part.started?.(child);
      child.stdout!.pipe(guard, { end: false });
    });

    const stream = (s: Readable) => new Promise<void>((done, failed) => {
      current = s;
      finished(s, { writable: false }, (err) => {
        current = null;
        if (err) failed(err);
        else done();
      });
      s.pipe(guard, { end: false });
    });

    (async () => {
      for (const part of o.parts) {
        if (settled) return;
        part.onStart?.();
        if ('sql' in part) guard.write(new TrustedSql(part.sql));
        else if ('program' in part) await program(part);
        else await stream(part.stream());
      }
      if (!settled) guard.end();
    })().catch(fail);
  });
}
