/**
 * What an AI (MCP) session of an access may not read in full: rules per column, and values that look like an e-mail
 * address or a token. Applied by DbBackup's MCP endpoint only, on the statement before it runs and on the rows before
 * they are answered. A client that logs in with the access's password is not affected: the database itself still
 * gives the access the whole column.
 *
 * - HIDE: the column cannot be used. A statement that names it is refused, and its values come back as "[hidden]".
 * - MASK: the column can be selected on its own, and its values come back starred: "ham***@c***.com". A row can
 *   be looked up by the whole value (WHERE email = '...'). Any other use is refused (see mcp-statement.ts): a
 *   function would hand the value over in another shape, and LIKE would find it out a letter at a time.
 *
 * Neither sees through a view or stored routine that already reads the column under another name: there only the
 * patterns can catch a value. For a wall, give the access no right on the column.
 */

export type ColumnMode = 'MASK' | 'HIDE';

export interface ColumnRule {
  /** A table name, or `*` for the column in any table */
  table: string;
  column: string;
  mode: ColumnMode;
}

export interface MaskConfig {
  rules: ColumnRule[];
  /** Also star anything in an answer that looks like an e-mail address or a token */
  patterns: boolean;
}

export const HIDDEN = '[hidden]';
export const MAX_COLUMN_RULES = 200;

/** The rules as stored (JSON), with anything that is not a rule left out */
export function parseColumnRules(stored: unknown): ColumnRule[] {
  if (!Array.isArray(stored)) return [];
  const rules: ColumnRule[] = [];
  for (const r of stored as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object') continue;
    const { table, column, mode } = r;
    if (typeof table !== 'string' || typeof column !== 'string' || !table.trim() || !column.trim()) continue;
    if (mode !== 'MASK' && mode !== 'HIDE') continue;
    rules.push({ table: table.trim(), column: column.trim(), mode });
  }
  return rules;
}

/** One rule per table and column (the last one given), in a fixed order */
export function normalizeColumnRules(rules: ColumnRule[]): ColumnRule[] {
  const byKey = new Map<string, ColumnRule>();
  for (const r of parseColumnRules(rules)) byKey.set(`${r.table.toLowerCase()}\u0000${r.column.toLowerCase()}`, r);
  return [...byKey.values()].sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column));
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** `name` as a whole identifier in a statement, quoted or not, whatever its case */
function names(sql: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_$])${escaped}(?![\\p{L}\\p{N}_$])`, 'iu').test(sql);
}

/**
 * Why a statement is refused, or null. Any mention of a hidden column counts, inside a string too: a statement
 * can be built from text (PREPARE), and refusing too much is the safe side.
 */
export function refusal(sql: string, config: MaskConfig | undefined): string | null {
  if (!config) return null;
  for (const r of config.rules) {
    if (r.mode !== 'HIDE' || !names(sql, r.column)) continue;
    if (r.table !== '*' && !names(sql, r.table)) continue;
    const where = r.table === '*' ? `column \`${r.column}\`` : `column \`${r.table}\`.\`${r.column}\``;
    return `The ${where} is hidden from AI access: it cannot be read, filtered on or written. Leave it out of the statement.`;
  }
  return null;
}

/** What the database says about a column of an answer (mysql2's column definition) */
export interface AnswerField {
  name: string;
  orgName?: string;
  orgTable?: string;
}

/**
 * The rule for each column of an answer. The database names the table and column a value comes from, so an alias
 * or `SELECT *` changes nothing. A column with no table (an expression, a derived table) is matched on its name.
 */
export function fieldModes(fields: AnswerField[], config: MaskConfig | undefined): (ColumnMode | null)[] {
  return fields.map((f) => {
    if (!config) return null;
    let mode: ColumnMode | null = null;
    for (const r of config.rules) {
      if (!same(f.orgName || f.name, r.column)) continue;
      if (r.table !== '*' && f.orgTable && !same(f.orgTable, r.table)) continue;
      if (r.mode === 'HIDE') return 'HIDE';
      mode = 'MASK';
    }
    return mode;
  });
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

/** `hamza@casaapps.com` as `ham***@c***.com` */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const keep = local.length > 3 ? 3 : 1;
  return `${local.slice(0, keep)}***@${domain.slice(0, 1)}***${dot > 0 ? domain.slice(dot) : ''}`;
}

/** A value of a masked column: its start, so rows can be told apart, and stars. NULL stays NULL */
export function maskValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') return '***';
  const text = v.trim();
  if (/^[^@\s]+@[^@\s]+$/.test(text)) return maskEmail(text);
  if (text.length >= 8) return `${text.slice(0, 3)}***`;
  if (text.length >= 4) return `${text.slice(0, 1)}***`;
  return '***';
}

/** Tokens that can be told by how they start: the start is kept, the rest starred */
const TOKENS: RegExp[] = [
  /\b(shp(?:at|ca|ss|pa|ua|tka)_)[A-Za-z0-9]{8,}/g, // Shopify
  /\b((?:sk|rk|pk)_(?:live|test)_)[A-Za-z0-9]{8,}/g, // Stripe
  /\b(whsec_)[A-Za-z0-9+/=]{8,}/g,
  /\b(gh[pousr]_)[A-Za-z0-9]{16,}/g, // GitHub
  /\b(github_pat_)[A-Za-z0-9_]{16,}/g,
  /\b(xox[abeprs]-)[A-Za-z0-9-]{8,}/g, // Slack
  /\b(dbbk_[a-z]+_)[A-Za-z0-9_-]{8,}/g, // DbBackup
  /\b(AKIA)[A-Z0-9]{16}\b/g, // AWS access key id
  /\b(eyJ)[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, // JWT
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g,
];

/** Text with every e-mail address and recognisable token in it starred */
export function scrubText(text: string): string {
  let out = text.replace(EMAIL, (m) => maskEmail(m));
  for (const re of TOKENS) out = out.replace(re, '$1***');
  return out;
}

/** A value of a column without a rule, with what looks like an e-mail address or a token starred */
export function scrubValue(v: unknown): unknown {
  if (typeof v === 'string') return scrubText(v);
  if (v && typeof v === 'object' && !Buffer.isBuffer(v)) {
    // A JSON column. The stars hold nothing that needs escaping, so the text stays JSON
    const text = JSON.stringify(v);
    const scrubbed = scrubText(text);
    if (scrubbed === text) return v;
    try { return JSON.parse(scrubbed); } catch { return scrubbed; }
  }
  return v;
}

/** One value of an answer, as the AI may see it */
export function maskCell(v: unknown, mode: ColumnMode | null, config: MaskConfig | undefined): unknown {
  if (mode === 'HIDE') return HIDDEN;
  if (mode === 'MASK') return maskValue(v);
  return config?.patterns ? scrubValue(v) : v;
}

/** The rules in a sentence, for the AI: what not to ask for, and what comes back starred */
export function describeRules(config: MaskConfig | undefined): string {
  if (!config) return '';
  const list = (mode: ColumnMode) => config.rules.filter((r) => r.mode === mode)
    .map((r) => (r.table === '*' ? r.column : `${r.table}.${r.column}`)).join(', ');
  const hidden = list('HIDE');
  const masked = list('MASK');
  return [
    hidden ? `Hidden columns, which a statement may not name at all: ${hidden}.` : '',
    masked ? `Columns whose values come back starred: ${masked}. Select them on their own (SELECT email) or look a row up by a whole value `
      + "(WHERE email = '...', IN (...), IS NULL), and work with the row's id. Any other use is refused: inside a function or expression, "
      + 'with LIKE, REGEXP, < or >, in ORDER BY, GROUP BY or a join, and in a subquery, CTE or UNION.' : '',
    config.rules.length ? 'Because of these rules every statement is checked before it runs: write one plain statement, and in a subquery name the columns instead of *.' : '',
    config.patterns ? 'Anything in an answer that looks like an e-mail address or a token is starred too.' : '',
  ].filter(Boolean).join(' ');
}
