import { Parser } from 'node-sql-parser';
import { refusal, type ColumnRule, type MaskConfig } from './mcp-mask';

/**
 * Whether a statement of an AI (MCP) session may run, for an access with column rules (see mcp-mask.ts).
 *
 * Starring the values of an answer is not enough: REVERSE(email), HEX(email) or SUBSTRING(email, 1, 6) hand the
 * value over in a shape no pattern knows, and WHERE email LIKE 'a%' finds it out a letter at a time. So the
 * statement is parsed, and a starred column may be used in two ways only:
 *
 * - on its own in the select list of the statement itself: `SELECT email`, `SELECT c.email AS x` (the value comes
 *   back starred, because the database names the column it is from);
 * - compared with a value that is written out, in WHERE or ON: `email = '...'`, `email IN ('...', '...')`,
 *   `email IS [NOT] NULL` (looking a row up by the whole value).
 *
 * Anything else is refused: inside a function or any other expression, LIKE / REGEXP / < / > / BETWEEN, ORDER BY,
 * GROUP BY, HAVING, a join on it, a subquery, CTE or UNION that selects it, and a statement that writes it. The
 * name it is given in the select list (`email AS e`) is the column too: `HAVING e LIKE 'a%'` and `ORDER BY e` are
 * refused like `HAVING email LIKE 'a%'`. So is `email COLLATE ...`, which the database answers as an expression,
 * with no column named for the value to be starred by.
 *
 * information_schema.COLUMN_STATISTICS is refused whole: a histogram holds values of the column it is of.
 *
 * `SELECT *` of the statement itself is allowed (starred and hidden columns come back starred and hidden). In a
 * subquery, a CTE or a UNION, `*` over a table with a rule is refused: the outer statement could give its columns
 * other names and put them in a function.
 *
 * A statement that cannot be parsed is refused, as is anything but SELECT, INSERT, REPLACE, UPDATE, DELETE, SHOW,
 * DESCRIBE and EXPLAIN: what cannot be read cannot be checked. Not seen: a view or stored routine that already
 * reads the column under another name. That is for the database's own rights to refuse.
 */

type Node = Record<string, unknown>;

const parser = new Parser();

const isNode = (v: unknown): v is Node => !!v && typeof v === 'object' && !Array.isArray(v);
const lower = (v: unknown) => String(v ?? '').toLowerCase();

/** The name in a node that holds one as text or as `{ expr: { value } }` (the parser gives both) */
function nameOf(v: unknown): string {
  if (typeof v === 'string') return v;
  if (isNode(v)) return nameOf(v.value ?? v.expr ?? v.name);
  return '';
}

const isColumn = (n: unknown): boolean => isNode(n) && n.type === 'column_ref';
const columnOf = (n: unknown): Node | null => (isColumn(n) ? n as Node : null);
const isStar = (n: Node) => nameOf(n.column) === '*';

const LITERALS = new Set(['single_quote_string', 'double_quote_string', 'string', 'number', 'bool', 'boolean', 'null', 'hex_string', 'bit_string']);

/** A value written out in the statement, or a list of them */
function isLiteral(n: unknown): boolean {
  if (!isNode(n)) return false;
  if (n.type === 'expr_list') return Array.isArray(n.value) && n.value.length > 0 && n.value.every(isLiteral);
  return LITERALS.has(String(n.type));
}

/** How often `name` stands in `text` as a whole word */
function mentions(text: string, name: string): number {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (text.match(new RegExp(`(?<![\\p{L}\\p{N}_$])${escaped}(?![\\p{L}\\p{N}_$])`, 'giu')) ?? []).length;
}

class Refused extends Error {}

const cannotCheck = (why: string) => new Refused(
  `This access has columns that are starred or hidden for AI access, so every statement is checked first, and this one ${why}. `
  + 'Write it as one plain SELECT (or INSERT, UPDATE, DELETE, SHOW, DESCRIBE, EXPLAIN).',
);

const starredUse = (r: ColumnRule) => new Refused(
  `The column \`${r.table === '*' ? '' : `${r.table}\`.\``}${r.column}\` is starred for AI access. It can be selected on its own `
  + `(SELECT ${r.column}: the value comes back starred) and compared with a whole value (WHERE ${r.column} = '...', IN (...), IS NULL). `
  + 'It cannot be used in a function or expression, with LIKE, REGEXP, < or >, in ORDER BY, GROUP BY or a join, or in a subquery, CTE or UNION. '
  + "Work with the row's id instead.",
);

const statistics = () => new Refused(
  'information_schema.COLUMN_STATISTICS cannot be read by an access with columns that are starred or hidden for AI access: '
  + 'a histogram holds values of the column it is of.',
);

const nestedStar = () => new Refused(
  'A table with columns that are starred or hidden for AI access cannot be read with * in a subquery, a CTE or a UNION: name the columns you need there.',
);

interface Scan {
  /** Every column the statement names */
  columns: Node[];
  /** The ones used in a way a starred column may be */
  allowed: Set<Node>;
  aliases: string[];
  /** The text of the statement's string values */
  strings: string[];
  /** What a name before a dot stands for: the tables it may be ('' for a subquery) */
  sources: Map<string, Set<string>>;
  tables: Set<string>;
  /** The statement itself is a single SELECT that sorts or groups by a column's number */
  byPosition: boolean;
  /** The select list of the statement itself */
  list: Node[];
  /** Every item of every select list that is given a name */
  named: Node[];
  /** Columns the statement itself selects, and those in its WHERE and ON: the database reads no select-list name there */
  unnamed: Set<Node>;
}

function columnsIn(node: unknown, into: Set<Node>): void {
  if (Array.isArray(node)) { for (const n of node) columnsIn(n, into); return; }
  if (!isNode(node)) return;
  if (isColumn(node)) into.add(node);
  for (const v of Object.values(node)) if (v && typeof v === 'object') columnsIn(v, into);
}

/** Comparisons a starred column may stand in: `col = value`, `col IN (values)`, `col IS [NOT] NULL`, joined by AND, OR, NOT */
function markComparisons(expr: unknown, scan: Scan): void {
  if (!isNode(expr)) return;
  if (expr.type === 'unary_expr' && lower(expr.operator) === 'not') { markComparisons(expr.expr, scan); return; }
  if (expr.type !== 'binary_expr') return;
  const op = lower(expr.operator);
  if (op === 'and' || op === 'or' || op === 'xor' || op === '&&' || op === '||') {
    markComparisons(expr.left, scan);
    markComparisons(expr.right, scan);
    return;
  }
  const left = columnOf(expr.left);
  if (!left || isStar(left) || left.collate) return;
  const right = expr.right;
  if (((op === '=' || op === 'in') && isLiteral(right)) || ((op === 'is' || op === 'is not') && isNode(right) && right.type === 'null')) {
    scan.allowed.add(left);
  }
}

const hasRule = (rules: ColumnRule[], table: string) => rules.some((r) => r.table === '*' || lower(r.table) === lower(table));

function select(sel: Node, own: boolean, scan: Scan, rules: ColumnRule[]): void {
  // The statement itself, and one SELECT only: in a UNION the answer's columns are named by its first part
  const top = own && !sel._next && !sel.set_op;
  if (isNode(sel.into) && sel.into.position) throw cannotCheck('puts its answer somewhere other than the answer (INTO)');
  const from = Array.isArray(sel.from) ? sel.from.filter(isNode) : [];
  const list = Array.isArray(sel.columns) ? sel.columns.filter(isNode) : [];
  for (const item of list) {
    if (typeof item.as === 'string') scan.named.push(item);
    const e = columnOf(item.expr);
    if (!e) continue;
    // An item of the list that is a column is the table's, whatever another item is named
    if (top) scan.unnamed.add(e);
    if (!isStar(e)) {
      // With COLLATE it is an expression to the database: the answer names no column for it
      if (top && !e.collate) scan.allowed.add(e);
      continue;
    }
    if (top) continue;
    const of = lower(e.table);
    for (const f of from) {
      if (typeof f.table !== 'string') continue;
      if (of && lower(f.as ?? f.table) !== of) continue;
      if (hasRule(rules, f.table)) throw nestedStar();
    }
  }
  markComparisons(sel.where, scan);
  for (const f of from) markComparisons(f.on, scan);
  if (top) {
    scan.list = list;
    columnsIn(sel.where, scan.unnamed);
    for (const f of from) columnsIn(f.on, scan.unnamed);
    const by = [
      ...(Array.isArray(sel.orderby) ? sel.orderby : []),
      // (SELECT ...) ORDER BY 2
      ...(Array.isArray(sel._orderby) ? sel._orderby : []),
      ...(isNode(sel.groupby) && Array.isArray(sel.groupby.columns) ? sel.groupby.columns : Array.isArray(sel.groupby) ? sel.groupby : []),
    ];
    scan.byPosition = by.some((b) => isNode(b) && (b.type === 'number' || (isNode(b.expr) && b.expr.type === 'number')));
  }
}

function walk(node: unknown, own: boolean, scan: Scan, rules: ColumnRule[]): void {
  if (Array.isArray(node)) { for (const n of node) walk(n, false, scan, rules); return; }
  if (!isNode(node)) return;
  if (node.type === 'select') select(node, own, scan, rules);
  else if (node.type === 'update' || node.type === 'delete') markComparisons(node.where, scan);
  if (isColumn(node)) {
    if (!isStar(node)) scan.columns.push(node);
  } else if (typeof node.type === 'string' && node.type.endsWith('string') && typeof node.value === 'string') {
    scan.strings.push(node.value);
  }
  if (typeof node.as === 'string') scan.aliases.push(node.as);
  // A table, or a subquery, the statement reads from
  if (!isColumn(node) && 'as' in node && (typeof node.table === 'string' || (isNode(node.expr) && isNode(node.expr.ast)))) {
    const table = typeof node.table === 'string' ? lower(node.table) : '';
    if (table) scan.tables.add(table);
    for (const name of new Set([lower(node.as), table])) {
      if (!name) continue;
      if (!scan.sources.has(name)) scan.sources.set(name, new Set());
      scan.sources.get(name)!.add(table);
    }
  }
  for (const v of Object.values(node)) if (v && typeof v === 'object') walk(v, false, scan, rules);
}

/** Whether a column the statement names is the rule's. In doubt it is */
function isRuled(col: Node, r: ColumnRule, scan: Scan): boolean {
  if (lower(nameOf(col.column)) !== lower(r.column)) return false;
  if (r.table === '*') return true;
  const of = lower(nameOf(col.table));
  if (!of) return scan.tables.has(lower(r.table));
  const tables = scan.sources.get(of);
  return !tables || tables.has('') || tables.has(lower(r.table));
}

function parse(sql: string): unknown {
  for (const database of ['MySQL', 'MariaDB']) {
    try { return parser.astify(sql, { database }); } catch { /* the other dialect, then refused */ }
  }
  throw cannotCheck('could not be read');
}

const CHECKED = new Set(['select', 'insert', 'replace', 'update', 'delete']);

function check(sql: string, config: MaskConfig): void {
  // SHOW tells of tables and columns, not of what is in them (a WHERE with a subquery could: that one is parsed)
  if (/^\s*SHOW\s/i.test(sql) && !/\bselect\b/i.test(sql)) return;
  // The database runs what is in an executable comment; a parser reads past it
  if (/\/\*M?!/i.test(sql)) throw cannotCheck('has an executable comment (/*! ... */)');
  let ast = parse(sql);
  if (Array.isArray(ast)) {
    if (ast.length !== 1) throw cannotCheck('is more than one statement');
    [ast] = ast;
  }
  if (!isNode(ast)) throw cannotCheck('could not be read');
  if (ast.type === 'show' || ast.type === 'desc') return;
  // The plan of a statement tells how many rows it would find, so it is checked like the statement
  const stmt = ast.type === 'explain' && isNode(ast.expr) ? ast.expr : ast;
  if (!CHECKED.has(String(stmt.type))) throw cannotCheck(`is a kind (${String(stmt.type).toUpperCase()}) that cannot be checked`);

  const scan: Scan = {
    columns: [], allowed: new Set(), aliases: [], strings: [], sources: new Map(), tables: new Set(), byPosition: false, list: [], named: [], unnamed: new Set(),
  };
  walk(stmt, true, scan, config.rules);
  if (scan.tables.has('column_statistics')) throw statistics();

  const starred = config.rules.filter((r) => r.mode === 'MASK');
  // The name a starred column is given in the select list is the column, wherever else it is used
  const given = new Map<string, ColumnRule>();
  for (const item of scan.named) {
    const e = columnOf(item.expr);
    const rule = e && !isStar(e) ? starred.find((r) => isRuled(e, r, scan)) : undefined;
    if (rule) given.set(lower(item.as), rule);
    // `SELECT BINARY email` is read as a column BINARY named email, and is the starred column as an expression
    const under = e && lower(nameOf(e.column)) === 'binary' ? starred.find((r) => lower(r.column) === lower(item.as)) : undefined;
    if (under) throw starredUse(under);
  }
  for (const col of scan.columns) {
    if (scan.unnamed.has(col)) continue;
    const rule = given.get(lower(nameOf(col.column)));
    if (rule && lower(nameOf(col.column)) !== lower(rule.column)) throw starredUse(rule);
  }
  for (const col of scan.columns) {
    if (scan.allowed.has(col)) continue;
    const rule = starred.find((r) => isRuled(col, r, scan));
    if (rule) throw starredUse(rule);
  }
  for (const r of starred) {
    // Named somewhere the parser did not give as a column: USING (...), the column written to, a part it skipped
    const seen = scan.columns.filter((c) => lower(nameOf(c.column)) === lower(r.column)).length
      + scan.aliases.filter((a) => lower(a) === lower(r.column)).length
      + scan.strings.reduce((n, s) => n + mentions(s, r.column), 0);
    if (mentions(sql, r.column) > seen && (r.table === '*' || mentions(sql, r.table) > 0)) throw starredUse(r);
  }
  // ORDER BY 2 sorts by a starred column without naming it
  if (scan.byPosition) {
    for (const item of scan.list) {
      const e = columnOf(item.expr);
      if (!e) continue;
      const rule = isStar(e)
        ? starred.find((r) => r.table === '*' || scan.tables.has(lower(r.table)))
        : starred.find((r) => isRuled(e, r, scan));
      if (rule) throw starredUse(rule);
    }
  }
}

/** Why a statement is refused for an access with column rules, or null */
export function statementRefusal(sql: string, config: MaskConfig | undefined): string | null {
  if (!config || !config.rules.length) return null;
  const hidden = refusal(sql, config);
  if (hidden) return hidden;
  try {
    check(sql, config);
    return null;
  } catch (e) {
    if (e instanceof Refused) return e.message;
    // Something in the statement the check itself did not expect: not run
    return cannotCheck('could not be read').message;
  }
}
