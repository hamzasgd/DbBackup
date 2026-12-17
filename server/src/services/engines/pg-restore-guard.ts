import crypto from 'crypto';
import { Transform, TransformCallback } from 'stream';
import { guardHelpersSql } from './pg-restore-guard.sql';

/**
 * Stream filter between a PostgreSQL SQL script (a plain-format backup, or
 * `pg_restore -f -` output of an archive) and the `psql` that runs it.
 *
 * A backup holds code written by every role of the source database: CHECK
 * constraints, domains and generated columns run while rows are loaded, and a
 * CHECK constraint added after the data runs over all rows. The restore login
 * is often far more privileged than those roles (a superuser), so that code
 * must not run as it:
 *
 * - `COPY ... FROM stdin` goes through pg_temp helpers (pg-restore-guard.sql.ts):
 *   tables where loading rows can run such code, and that the restore login does
 *   not own, are loaded through a staging table by a SECURITY DEFINER function
 *   owned by the table owner. Other tables are loaded directly, as before.
 * - `ALTER TABLE ... ADD CONSTRAINT ... CHECK` runs as the table owner the same way.
 *
 * It also makes the restore all-or-nothing: the script runs in one transaction
 * (the caller sends COMMIT only after the whole backup was read), so a failed
 * ALTER ... OWNER TO, a missing role or a truncated file leaves the database as it
 * was, instead of leaving objects owned by the restore login. Large-object
 * BEGIN / COMMIT pairs in the script are dropped; other transaction control,
 * SET ROLE / SESSION AUTHORIZATION and psql backslash commands are refused. So is
 * a plain string where a backslash stands right before a quote: where it ends
 * depends on standard_conforming_strings, which the backup itself can turn off.
 *
 * To find statement boundaries exactly where psql does (a function body can hold
 * text that looks like COPY), it lexes the script the way psql does: quotes,
 * dollar quotes, comments, parentheses and BEGIN ... END in SQL-standard function
 * bodies. The text is handled as latin1 so bytes pass through unchanged.
 *
 * The script can come in several parts (one pg_dump output per section of a
 * migration): write a `TrustedSql` between two parts to add SQL of this app's
 * own there. It is passed through as is, after a check that the part before it
 * ended with a complete statement.
 */

type LexState = 'sql' | 'squote' | 'equote' | 'dquote' | 'dollar' | 'comment';

const ID = String.raw`(?:[A-Za-z_][A-Za-z0-9_$]*|"(?:[^"]|"")+")`;
const QN = String.raw`(${ID})\.(${ID})`;
const COPY_RE = new RegExp(String.raw`^COPY\s+${QN}\s+(?:\((${ID}(?:\s*,\s*${ID})*)\)\s+)?FROM\s+stdin;$`);
const CHECK_RE = new RegExp(String.raw`^ALTER\s+(?:FOREIGN\s+)?TABLE\s+(?:ONLY\s+)?${QN}\s+ADD\s+CONSTRAINT\s+${ID}\s+CHECK\b`);
const ID_G = new RegExp(ID, 'g');
const TX_WORDS = new Set(['BEGIN', 'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'START', 'SAVEPOINT', 'RELEASE', 'PREPARE']);

const IDENT = /[A-Za-z\x80-\xff_][A-Za-z\x80-\xff_0-9$]*/y;
const NUMBER = /(?:[0-9][0-9_]*(?:\.(?!\.)[0-9_]*)?|\.[0-9][0-9_]*)(?:[eE][+-]?[0-9]+)?(?:[A-Za-z\x80-\xff_][A-Za-z\x80-\xff_0-9$]*)?/y;
const DOLLAR = /\$(?:[A-Za-z\x80-\xff_][A-Za-z\x80-\xff_0-9]*)?\$/y;
const PARAM = /\$[0-9]+/y;
const RESTRICT_LINE = /^\\(?:restrict|unrestrict)[ \t]+[A-Za-z0-9]+[ \t\r]*\n?$/;

function sticky(re: RegExp, text: string, at: number): string | null {
  re.lastIndex = at;
  const m = re.exec(text);
  return m ? m[0] : null;
}

/** An identifier as pg_dump prints it -> the name (quotes removed, unquoted ones folded like the server does). */
function identName(id: string): string {
  return id.startsWith('"') ? id.slice(1, -1).replace(/""/g, '"') : id.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function preview(stmt: string): string {
  const s = stmt.replace(/\s+/g, ' ').trim();
  return s.length > 120 ? `${s.slice(0, 120)}...` : s;
}

/** SQL written by this app (not from a backup), to put between two parts of the script. */
export class TrustedSql {
  constructor(readonly sql: string) {}
}

export interface PgRestoreGuardOptions {
  /** Key for psql's \restrict, or null when the psql in use has no restricted mode. */
  restrictKey: string | null;
}

export class PgRestoreGuard extends Transform {
  private readonly id = crypto.randomBytes(6).toString('hex');
  private readonly tag = `$dbbk_${crypto.randomBytes(12).toString('hex')}$`;
  private readonly key: string | null;
  private rest = '';
  private inCopy = false;
  // psql lexer state
  private st: LexState = 'sql';
  private dollarTag = '';
  private commentDepth = 0;
  private paren = 0;
  private begin = 0;
  private idents: string[] = [];
  private stmt = '';
  private started = false;
  private lastString: 'squote' | 'equote' | null = null; // a string just ended: it continues after a newline
  private sawNewline = false;

  constructor(opts: PgRestoreGuardOptions) {
    // Object mode on the writable side, for TrustedSql; the script itself is written as Buffers
    super({ writableObjectMode: true });
    this.key = opts.restrictKey;
    // psql runs SQL in restricted mode, but no backslash command (\! shell, \o files, \c servers) but ours
    this.push(Buffer.from(`${this.key ? `\\restrict ${this.key}\n` : ''}BEGIN;\n${guardHelpersSql(this.id)}\n`, 'latin1'));
  }

  /** Name prefix of the pg_temp helpers (for tests). */
  get helperPrefix(): string {
    return `pg_temp.dbbk_${this.id}`;
  }

  _transform(chunk: Buffer | string | TrustedSql, _enc: BufferEncoding, cb: TransformCallback): void {
    try {
      if (chunk instanceof TrustedSql) {
        const out = this.endPart('A part of the SQL script ends in the middle of a statement (it is incomplete)');
        this.push(Buffer.concat([Buffer.from(out, 'latin1'), Buffer.from(chunk.sql, 'utf8')]));
        return cb();
      }
      const text = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8').toString('latin1') : chunk.toString('latin1');
      const out = this.consume(this.rest + text);
      if (out) this.push(Buffer.from(out, 'latin1'));
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }

  _flush(cb: TransformCallback): void {
    try {
      const out = this.endPart('The backup ends in the middle of a statement (the file is incomplete)');
      this.push(Buffer.from(`${out}SELECT ${this.helperPrefix}_check_temp();\n`, 'latin1'));
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }

  /** At the end of a part of the script: handles a last line without a newline, then checks the part ended with a complete statement. */
  private endPart(message: string): string {
    let out = this.consume(this.rest);
    if (this.rest) {
      if (this.inCopy) throw new Error('The backup ends inside the data of a table (the file is incomplete)');
      out += this.sqlLine(this.rest);
      this.rest = '';
    }
    if (this.inCopy) throw new Error('The backup ends inside the data of a table (the file is incomplete)');
    if (this.st !== 'sql' || this.started) throw new Error(message);
    return out;
  }

  /** Handles every complete line of `text`; keeps the incomplete rest. */
  private consume(text: string): string {
    let out = '';
    let start = 0;
    while (start < text.length) {
      if (this.inCopy) {
        // Table data: copied through unchanged up to a line that is exactly \.
        let pos = start;
        let end = -1;
        for (;;) {
          if (text.startsWith('\\.\n', pos)) { end = pos + 3; break; }
          if (text.startsWith('\\.\r\n', pos)) { end = pos + 4; break; }
          const nl = text.indexOf('\n', pos);
          if (nl < 0) break;
          pos = nl + 1;
        }
        if (end < 0) {
          out += text.slice(start, pos);
          start = pos;
          break;
        }
        out += `${text.slice(start, end)}SELECT ${this.helperPrefix}_done();\n`;
        this.inCopy = false;
        start = end;
        continue;
      }
      const nl = text.indexOf('\n', start);
      if (nl < 0) break;
      out += this.sqlLine(text.slice(start, nl + 1));
      start = nl + 1;
    }
    this.rest = text.slice(start);
    return out;
  }

  /** One line of SQL (with its newline). Returns what to send to psql. */
  private sqlLine(line: string): string {
    let out = '';
    const n = line.length;
    const keep = (s: string) => {
      if (this.started) this.stmt += s;
      else out += s;
    };
    let i = 0;
    while (i < n) {
      if (this.st === 'comment') {
        let j = i;
        while (j < n) {
          if (line[j] === '/' && line[j + 1] === '*') { this.commentDepth++; j += 2; continue; }
          if (line[j] === '*' && line[j + 1] === '/') {
            j += 2;
            if (--this.commentDepth === 0) { this.st = 'sql'; break; }
            continue;
          }
          j++;
        }
        keep(line.slice(i, j));
        i = j;
        continue;
      }
      if (this.st === 'squote' || this.st === 'equote') {
        let j = i;
        while (j < n) {
          const c = line[j];
          if (c === '\\' && this.st === 'equote') { j += 2; continue; }
          if (c === '\\') {
            // psql reads a plain string by the server's standard_conforming_strings: with it off a
            // backslash escapes the quote after it, with it on it does not. The setting can be changed
            // from inside the backup (SET, set_config, ALTER DATABASE ... SET), so a quote that the two
            // readings place differently is refused: everything else reads the same either way.
            let k = j;
            while (line[k] === '\\') k++;
            if (line[k] === "'" && (k - j) % 2 === 1) {
              throw new Error(`The backup has a string with a backslash right before a quote, which a restore does not run: ${preview(line.slice(i))}`);
            }
            j = k;
            continue;
          }
          if (c === "'") {
            if (line[j + 1] === "'") { j += 2; continue; }
            j++;
            this.lastString = this.st;
            this.sawNewline = false;
            this.st = 'sql';
            break;
          }
          j++;
        }
        j = Math.min(j, n);
        this.stmt += line.slice(i, j);
        i = j;
        continue;
      }
      if (this.st === 'dquote') {
        let j = i;
        while (j < n) {
          if (line[j] === '"') {
            if (line[j + 1] === '"') { j += 2; continue; }
            j++;
            this.st = 'sql';
            break;
          }
          j++;
        }
        this.stmt += line.slice(i, j);
        i = j;
        continue;
      }
      if (this.st === 'dollar') {
        const at = line.indexOf(this.dollarTag, i);
        const j = at < 0 ? n : at + this.dollarTag.length;
        if (at >= 0) this.st = 'sql';
        this.stmt += line.slice(i, j);
        i = j;
        continue;
      }

      // SQL
      const c = line[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f') {
        if (c === '\n' || c === '\r') this.sawNewline = true;
        keep(c);
        i++;
        continue;
      }
      if (c === '-' && line[i + 1] === '-') {
        let j = i;
        while (j < n && line[j] !== '\n' && line[j] !== '\r') j++;
        keep(line.slice(i, j));
        i = j;
        continue;
      }
      // A string followed by whitespace with a newline and another string is one string
      const continued = this.lastString && this.sawNewline ? this.lastString : null;
      this.lastString = null;
      if (c === '/' && line[i + 1] === '*') {
        this.st = 'comment';
        this.commentDepth = 1;
        keep('/*');
        i += 2;
        continue;
      }
      if (c === '\\') {
        // The backup's own \restrict / \unrestrict lines: ours is in place instead
        if (!this.started && RESTRICT_LINE.test(line.slice(i))) break;
        throw new Error(`The backup contains a psql command, which a restore does not run: ${preview(line.slice(i))}`);
      }

      if (!this.started) {
        this.started = true;
        this.stmt = '';
      }
      if (c === "'") {
        this.st = continued ?? 'squote';
        this.stmt += c;
        i++;
        continue;
      }
      if (c === '"') {
        this.st = 'dquote';
        this.stmt += c;
        i++;
        continue;
      }
      if (c === '$') {
        const tag = sticky(DOLLAR, line, i);
        if (tag) {
          this.st = 'dollar';
          this.dollarTag = tag;
          this.stmt += tag;
          i += tag.length;
          continue;
        }
        const param = sticky(PARAM, line, i) ?? '$';
        this.stmt += param;
        i += param.length;
        continue;
      }
      const word = sticky(IDENT, line, i);
      if (word) {
        this.stmt += word;
        i += word.length;
        const next = line[i];
        if (next === "'" && /^[eE]$/.test(word)) {
          this.st = 'equote';
          this.stmt += next;
          i++;
          continue;
        }
        if (next === "'" && /^[bBxXnN]$/.test(word)) continue; // bit / hex / national string: not an identifier
        if (/^[uU]$/.test(word) && next === '&' && (line[i + 1] === "'" || line[i + 1] === '"')) {
          this.st = line[i + 1] === "'" ? 'squote' : 'dquote';
          this.stmt += line.slice(i, i + 2);
          i += 2;
          continue;
        }
        this.trackIdentifier(word);
        continue;
      }
      const num = sticky(NUMBER, line, i);
      if (num) {
        this.stmt += num;
        i += num.length;
        continue;
      }
      this.stmt += c;
      i++;
      if (c === '(') {
        this.paren++;
      } else if (c === ')') {
        if (this.paren > 0) this.paren--;
      } else if (c === ';' && this.paren === 0 && this.begin === 0) {
        const stmt = this.stmt;
        this.started = false;
        this.stmt = '';
        this.idents = [];
        const copy = this.endStatement(stmt);
        if (copy !== null) {
          // COPY data starts on the next line, so nothing may follow on this one
          const tail = line.slice(i);
          if (!/^[ \t]*\r?\n?$/.test(tail)) throw new Error(`Unexpected text after a COPY statement in the backup: ${preview(tail)}`);
          this.inCopy = true;
          return out + copy + tail;
        }
        out += this.replacement;
      }
    }
    return out;
  }

  private replacement = '';

  /**
   * psql counts BEGIN / CASE / END only in CREATE [OR REPLACE] FUNCTION|PROCEDURE,
   * from the first words of the statement outside parentheses.
   */
  private trackIdentifier(word: string): void {
    if (this.paren !== 0) return;
    const w = word.toLowerCase();
    if (this.idents.length < 16) {
      this.idents.push(['create', 'function', 'procedure', 'or', 'replace'].includes(w) ? w[0] : '');
    }
    const id = this.idents;
    const createRoutine = id[0] === 'c' &&
      (id[1] === 'f' || id[1] === 'p' || (id[1] === 'o' && id[2] === 'r' && (id[3] === 'f' || id[3] === 'p')));
    if (!createRoutine) return;
    if (w === 'begin') this.begin++;
    else if (w === 'case') { if (this.begin >= 1) this.begin++; }
    else if (w === 'end') { if (this.begin > 0) this.begin--; }
  }

  /** A complete statement (from its first token to the ';'). Sets this.replacement, or returns the COPY to send. */
  private endStatement(stmt: string): string | null {
    const word = (/^[A-Za-z]+/.exec(stmt)?.[0] ?? '').toUpperCase();
    this.replacement = stmt;
    const p = this.helperPrefix;
    if (word === 'COPY') {
      const m = COPY_RE.exec(stmt);
      if (!m) throw new Error(`Unsupported COPY statement in the backup: ${preview(stmt)}`);
      const cols = m[3] ? (m[3].match(ID_G) ?? []).map((c) => this.literal(identName(c))) : [];
      const call = `SELECT ${p}_copy(${this.literal(identName(m[1]))}, ${this.literal(identName(m[2]))}, ` +
        `ARRAY[${cols.join(', ')}]::pg_catalog.text[]) AS target \\gset dbbk_${this.id}_\n`;
      return this.key
        ? `\\unrestrict ${this.key}\n${call}\\restrict ${this.key}\nCOPY :dbbk_${this.id}_target FROM stdin;`
        : `${call}COPY :dbbk_${this.id}_target FROM stdin;`;
    }
    if (word === 'ALTER') {
      const m = CHECK_RE.exec(stmt);
      if (m) {
        this.replacement = `SELECT ${p}_alter(${this.literal(identName(m[1]))}, ${this.literal(identName(m[2]))}, ` +
          `${this.literal(stmt.slice(0, -1))});`;
      }
      return null;
    }
    if (TX_WORDS.has(word)) {
      // pg_dump wraps large objects in BEGIN; ... COMMIT; the whole restore is one transaction already
      if (/^(?:BEGIN|COMMIT);$/i.test(stmt)) {
        this.replacement = '';
        return null;
      }
      throw new Error(`Unexpected transaction command in the backup: ${preview(stmt)}`);
    }
    if ((word === 'SET' || word === 'RESET') &&
        /^(?:SET|RESET)\s+(?:(?:LOCAL|SESSION)\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\b/i.test(stmt)) {
      throw new Error(`Unexpected role change in the backup: ${preview(stmt)}`);
    }
    // pg_dump writes `SET standard_conforming_strings = on;` and nothing else for this setting
    if ((word === 'SET' || word === 'RESET') &&
        /^(?:SET|RESET)\s+(?:(?:LOCAL|SESSION)\s+)?standard_conforming_strings\b/i.test(stmt) &&
        !/^SET\s+standard_conforming_strings\s*(?:=|\s+TO\s+)\s*'?on'?\s*;$/i.test(stmt)) {
      throw new Error(`Unexpected change of how strings are read in the backup: ${preview(stmt)}`);
    }
    return null;
  }

  /** Dollar-quoted literal with this restore's random tag. */
  private literal(s: string): string {
    if ((s + this.tag).indexOf(this.tag) !== s.length) throw new Error('Unexpected text in the backup');
    return `${this.tag}${s}${this.tag}`;
  }
}
