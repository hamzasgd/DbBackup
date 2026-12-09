/**
 * Whether a query would change the database user behind an access itself: its password or its name.
 *
 * This is a second line only. Where the database can refuse it (MySQL 8.0.13 and later), the user behind an
 * access is made with PASSWORD REQUIRE CURRENT, and the database refuses every way of asking. MariaDB and older
 * MySQL have no such setting, so there the gateway refuses the forms it can see in the text: at the start of any
 * statement of a query (comments, executable comments and several statements in one query included), inside a
 * stored program's body, and in the text given to PREPARE or EXECUTE IMMEDIATE. A statement put together at run
 * time from variables is not seen. That is why the user is also locked while the access is off, and gets a new
 * password when it is turned on again or its password is reset (see provision.ts).
 *
 * The text is read once from start to end (twice if it holds a backslash), with no regex that backtracks.
 */

interface Piece {
  /** The statement with its comments taken out and every quoted string replaced by '' */
  code: string;
  /** The contents of its quoted strings, in order */
  literals: string[];
}

/** Characters where something other than plain code may start */
const SPECIAL = /['"`/*#;-]/g;

/**
 * The statements of a query as the database splits them. `backslash`: a backslash escapes the next character in a
 * string (the default; off with the NO_BACKSLASH_ESCAPES mode, which a session can set itself)
 */
function statements(sql: string, backslash: boolean): Piece[] {
  const out: Piece[] = [];
  let parts: string[] = [];
  let literals: string[] = [];
  let inExecutable = false;
  const n = sql.length;
  let i = 0;
  while (i < n) {
    SPECIAL.lastIndex = i;
    const m = SPECIAL.exec(sql);
    const at = m ? m.index : n;
    if (at > i) parts.push(sql.slice(i, at));
    if (!m) break;
    i = at;
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      let text = '';
      for (;;) {
        const close = sql.indexOf(ch, j);
        const esc = backslash ? sql.indexOf('\\', j) : -1;
        if (esc >= 0 && (close < 0 || esc < close)) {
          text += sql.slice(j, esc) + (sql[esc + 1] ?? '');
          j = esc + 2;
          continue;
        }
        if (close < 0) { text += sql.slice(j); j = n; break; }
        text += sql.slice(j, close);
        if (sql[close + 1] === ch) { text += ch; j = close + 2; continue; }
        j = close + 1;
        break;
      }
      literals.push(text);
      parts.push(" '' ");
      i = j;
    } else if (ch === '`') {
      let j = i + 1;
      for (;;) {
        const close = sql.indexOf('`', j);
        if (close < 0) { j = n; break; }
        if (sql[close + 1] === '`') { j = close + 2; continue; }
        j = close + 1;
        break;
      }
      parts.push(' `name` ');
      i = j;
    } else if (ch === '/' && sql[i + 1] === '*') {
      // `/*! ... */` and `/*M! ... */` (optionally with a version) are run by the database: they count as code,
      // whatever the version
      let j = i + 2;
      if (sql[j] === 'M' && sql[j + 1] === '!') j++;
      if (sql[j] === '!') {
        j++;
        while (j < n && j < i + 12 && sql[j] >= '0' && sql[j] <= '9') j++;
        inExecutable = true;
        parts.push(' ');
        i = j;
      } else {
        const end = sql.indexOf('*/', i + 2);
        parts.push(' ');
        i = end < 0 ? n : end + 2;
      }
    } else if (ch === '*' && sql[i + 1] === '/' && inExecutable) {
      inExecutable = false;
      parts.push(' ');
      i += 2;
    } else if (ch === '#' || (ch === '-' && sql[i + 1] === '-' && (i + 2 >= n || sql.charCodeAt(i + 2) <= 32))) {
      const end = sql.indexOf('\n', i);
      parts.push(' ');
      i = end < 0 ? n : end + 1;
    } else if (ch === ';') {
      out.push({ code: parts.join(''), literals });
      parts = [];
      literals = [];
      i++;
    } else {
      parts.push(ch);
      i++;
    }
  }
  out.push({ code: parts.join(''), literals });
  return out;
}

const CHANGE = String.raw`(?:SET\s+PASSWORD|ALTER\s+USER|RENAME\s+USER)\b`;
/** At the start of a statement, or of one inside a stored program's body (after BEGIN, THEN, a label, ...) */
const OWN_CHANGE = new RegExp(String.raw`(?:^|\b(?:BEGIN|THEN|ELSE|DO|LOOP|REPEAT|ROW)\s+|:\s*)${CHANGE}`, 'i');
/** A routine whose whole body is the one statement, after its characteristics */
const ROUTINE_BODY = new RegExp(String.raw`(?:\)\s*|''\s*|\b(?:DETERMINISTIC|SQL|DATA|DEFINER|INVOKER)\s+)${CHANGE}`, 'i');
const CREATE = /^CREATE\b/i;
const DYNAMIC = /^(?:PREPARE|EXECUTE\s+IMMEDIATE)\b/i;
/** Text that can hold none of it is not read further */
const MAYBE = /PASSWORD|USER|PREPARE|IMMEDIATE/i;

function check(sql: string, backslash: boolean, depth: number): boolean {
  for (const s of statements(sql, backslash)) {
    const code = s.code.trimStart();
    if (OWN_CHANGE.test(code)) return true;
    if (CREATE.test(code) && ROUTINE_BODY.test(code)) return true;
    // PREPARE s FROM 'ALTER USER ...', or put together from literals ('ALTER ' 'USER ...', CONCAT('ALTER ', ...))
    if (depth < 3 && s.literals.length && DYNAMIC.test(code) && check(s.literals.join(''), backslash, depth + 1)) return true;
  }
  return false;
}

/** A statement in this text changes the password or the name of the database user it runs as */
export function changesOwnAccount(sql: string): boolean {
  if (!MAYBE.test(sql)) return false;
  // Read both ways a backslash can be taken: the session decides with NO_BACKSLASH_ESCAPES
  return check(sql, true, 0) || (sql.includes('\\') && check(sql, false, 0));
}
