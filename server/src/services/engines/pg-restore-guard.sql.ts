/**
 * Server-side helpers for PgRestoreGuard (see pg-restore-guard.ts). They are
 * created in pg_temp at the start of a restore and vanish with the session.
 *
 * Code from the backup that the restore makes the server run (CHECK constraints,
 * domain checks and generated columns while rows are loaded, a CHECK constraint
 * added after the data) runs as the owner of the table, inside a SECURITY
 * DEFINER function. PostgreSQL refuses SET ROLE / RESET ROLE / SET SESSION
 * AUTHORIZATION in there, so that code cannot get back to the login that runs
 * the restore (with SET ROLE alone it could: `set_config('role', 'none', false)`).
 *
 * Every name is qualified (pg_catalog / pg_temp, OPERATOR(pg_catalog.x) where the
 * code runs right after the backup's code), because that code can change
 * search_path or other settings; they are put back after each such step.
 */
export function guardHelpersSql(id: string): string {
  const p = `pg_temp.dbbk_${id}`;
  const stage = `dbbk_${id}_stage`;
  return `CREATE TEMP TABLE dbbk_${id}_settings (name pg_catalog.text, value pg_catalog.text);
CREATE TEMP TABLE dbbk_${id}_pending (own pg_catalog.name, stmt pg_catalog.text);

CREATE FUNCTION ${p}_snap() RETURNS void LANGUAGE sql AS $f$
  DELETE FROM pg_temp.dbbk_${id}_settings;
  INSERT INTO pg_temp.dbbk_${id}_settings
  SELECT s.name, pg_catalog.current_setting(s.name) FROM pg_catalog.pg_settings s
   WHERE s.context OPERATOR(pg_catalog.=) ANY (ARRAY['user', 'superuser'])
     AND s.name OPERATOR(pg_catalog.<>) ALL (ARRAY['role', 'session_authorization'])
     AND s.name NOT LIKE 'transaction%';
$f$;

CREATE FUNCTION ${p}_restore() RETURNS void LANGUAGE plpgsql AS $f$
DECLARE
  v_name pg_catalog.text;
  v_value pg_catalog.text;
BEGIN
  SELECT s.value INTO v_value FROM pg_temp.dbbk_${id}_settings s WHERE s.name OPERATOR(pg_catalog.=) 'search_path';
  PERFORM pg_catalog.set_config('search_path', v_value, false);
  FOR v_name, v_value IN SELECT s.name, s.value FROM pg_temp.dbbk_${id}_settings s LOOP
    IF pg_catalog.current_setting(v_name) OPERATOR(pg_catalog.<>) v_value THEN
      PERFORM pg_catalog.set_config(v_name, v_value, false);
    END IF;
  END LOOP;
  PERFORM ${p}_check_temp();
END
$f$;

-- Temporary tables and types are looked up before pg_catalog, so objects the
-- backup's code left in this session's pg_temp could stand in for built-in ones.
CREATE FUNCTION ${p}_check_temp() RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c
              WHERE c.relnamespace OPERATOR(pg_catalog.=) pg_catalog.pg_my_temp_schema()
                AND c.relowner OPERATOR(pg_catalog.<>) (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) CURRENT_USER))
  OR EXISTS (SELECT 1 FROM pg_catalog.pg_type t
              WHERE t.typnamespace OPERATOR(pg_catalog.=) pg_catalog.pg_my_temp_schema()
                AND t.typowner OPERATOR(pg_catalog.<>) (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) CURRENT_USER))
  THEN
    RAISE EXCEPTION 'code in the backup created temporary objects during the restore; the restore was stopped';
  END IF;
END
$f$;

-- Runs one statement as p_own, inside a SECURITY DEFINER function.
CREATE FUNCTION ${p}_as(p_own pg_catalog.name, p_stmt pg_catalog.text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE
  v_sp pg_catalog.text := pg_catalog.current_setting('search_path');
BEGIN
  EXECUTE pg_catalog.format('CREATE FUNCTION pg_temp.dbbk_${id}_run() RETURNS void LANGUAGE sql SECURITY DEFINER AS %L', p_stmt);
  EXECUTE pg_catalog.format('ALTER FUNCTION pg_temp.dbbk_${id}_run() OWNER TO %I', p_own);
  EXECUTE 'SELECT pg_temp.dbbk_${id}_run()';
  PERFORM pg_catalog.set_config('search_path', v_sp, false);
  EXECUTE 'DROP FUNCTION pg_temp.dbbk_${id}_run()';
END
$f$;

-- Could loading rows into this table run code written by a user (CHECK
-- constraints, domains, generated columns, triggers, expression indexes,
-- partition key expressions, column defaults)? Built-in, enum and base types
-- are safe: only superusers can create base types.
CREATE FUNCTION ${p}_risky(p_rel pg_catalog.oid, p_ncols pg_catalog.int4) RETURNS boolean LANGUAGE sql AS $f$
  WITH RECURSIVE up(r) AS (
    SELECT p_rel UNION SELECT i.inhparent FROM pg_catalog.pg_inherits i JOIN up ON i.inhrelid = up.r
  ), down(r) AS (
    SELECT p_rel UNION SELECT i.inhrelid FROM pg_catalog.pg_inherits i JOIN down ON i.inhparent = down.r
  ), rels(r) AS (SELECT r FROM up UNION SELECT r FROM down)
  SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c JOIN rels ON c.conrelid = rels.r WHERE c.contype = 'c')
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t JOIN rels ON t.tgrelid = rels.r)
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_index x JOIN rels ON x.indrelid = rels.r
                  WHERE x.indexprs IS NOT NULL OR x.indpred IS NOT NULL)
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_partitioned_table pt JOIN rels ON pt.partrelid = rels.r
                  WHERE pt.partexprs IS NOT NULL)
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a JOIN rels ON a.attrelid = rels.r
                  WHERE a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated <> '')
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                   JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
                   LEFT JOIN pg_catalog.pg_type e ON e.oid = t.typelem AND t.typcategory = 'A'
                  WHERE a.attrelid = p_rel AND a.attnum > 0 AND NOT a.attisdropped
                    AND NOT (CASE WHEN t.typcategory = 'A'
                      THEN e.oid IS NOT NULL AND (e.typtype = 'e' OR (e.typtype = 'b' AND e.typcategory <> 'A')
                                                  OR (e.typtype IN ('r', 'm') AND e.oid < 16384))
                      ELSE t.typtype = 'e' OR t.typtype = 'b' OR (t.typtype IN ('r', 'm') AND t.oid < 16384) END))
      OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_attribute a
           WHERE a.attrelid = p_rel AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '') <> p_ncols
$f$;

CREATE FUNCTION ${p}_owner(p_schema pg_catalog.text, p_rel pg_catalog.text, OUT v_rel pg_catalog.oid, OUT v_own pg_catalog.name, OUT v_ident pg_catalog.text)
LANGUAGE plpgsql AS $f$
BEGIN
  SELECT c.oid, r.rolname, pg_catalog.format('%I.%I', n.nspname, c.relname) INTO v_rel, v_own, v_ident
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
   WHERE n.nspname = p_schema AND c.relname = p_rel;
  IF v_rel IS NULL THEN
    RAISE EXCEPTION 'table %.% does not exist', pg_catalog.quote_ident(p_schema), pg_catalog.quote_ident(p_rel);
  END IF;
END
$f$;

-- Before a COPY: returns what to COPY into. The table itself when nothing in it
-- can run code, or when the login running the restore owns it; otherwise a
-- staging table of text columns, which ${p}_done() loads into the table as its owner.
CREATE FUNCTION ${p}_copy(p_schema pg_catalog.text, p_rel pg_catalog.text, p_cols pg_catalog.text[]) RETURNS pg_catalog.text
LANGUAGE plpgsql AS $f$
DECLARE
  v_t record;
  v_n pg_catalog.int4 := COALESCE(pg_catalog.array_length(p_cols, 1), 0);
  v_cols pg_catalog.text := '';
  v_exprs pg_catalog.text;
  v_found pg_catalog.int4;
BEGIN
  v_t := ${p}_owner(p_schema, p_rel);
  PERFORM ${p}_snap();
  IF v_n > 0 THEN
    SELECT ' (' || pg_catalog.string_agg(pg_catalog.format('%I', u.c), ', ' ORDER BY u.o) || ')' INTO v_cols
      FROM pg_catalog.unnest(p_cols) WITH ORDINALITY u(c, o);
  END IF;
  IF v_t.v_own = CURRENT_USER OR NOT ${p}_risky(v_t.v_rel, v_n) THEN
    RETURN v_t.v_ident || v_cols;
  END IF;

  SELECT pg_catalog.count(*),
         pg_catalog.string_agg(CASE WHEN f.prorettype = a.atttypid
           -- the type's input function, as COPY calls it
           THEN pg_catalog.format('%I.%I(s.c%s::pg_catalog.cstring%s)', fn.nspname, f.proname, k.o,
                  CASE f.pronargs WHEN 1 THEN ''
                    WHEN 2 THEN pg_catalog.format(', %s::pg_catalog.oid', CASE WHEN t.typelem <> 0 THEN t.typelem ELSE t.oid END)
                    ELSE pg_catalog.format(', %s::pg_catalog.oid, (%s)::pg_catalog.int4',
                           CASE WHEN t.typelem <> 0 THEN t.typelem ELSE t.oid END, a.atttypmod) END)
           -- domains, arrays, composites, enums, ranges: their input functions are polymorphic
           ELSE pg_catalog.format('s.c%s::%s', k.o, pg_catalog.format_type(a.atttypid, a.atttypmod)) END,
           ', ' ORDER BY k.o)
    INTO v_found, v_exprs
    FROM pg_catalog.unnest(p_cols) WITH ORDINALITY k(col, o)
    JOIN pg_catalog.pg_attribute a ON a.attrelid = v_t.v_rel AND a.attname = k.col::pg_catalog.name AND a.attnum > 0 AND NOT a.attisdropped
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    JOIN pg_catalog.pg_proc f ON f.oid = t.typinput
    JOIN pg_catalog.pg_namespace fn ON fn.oid = f.pronamespace;
  IF v_found <> v_n THEN
    RAISE EXCEPTION 'the columns of % in the backup do not match the table', v_t.v_ident;
  END IF;

  EXECUTE pg_catalog.format('CREATE TEMP TABLE ${stage} (%s)',
    (SELECT COALESCE(pg_catalog.string_agg(pg_catalog.format('c%s pg_catalog.text', g), ', ' ORDER BY g), '')
       FROM pg_catalog.generate_series(1, v_n) g));
  EXECUTE pg_catalog.format('GRANT SELECT ON pg_temp.${stage} TO %I', v_t.v_own);
  INSERT INTO pg_temp.dbbk_${id}_pending VALUES (v_t.v_own,
    pg_catalog.format('INSERT INTO %s%s OVERRIDING SYSTEM VALUE SELECT %s FROM pg_temp.${stage} s',
      v_t.v_ident, v_cols, COALESCE(v_exprs, '')));
  RETURN 'pg_temp.${stage}';
END
$f$;

-- After the rows of a COPY
CREATE FUNCTION ${p}_done() RETURNS void LANGUAGE plpgsql AS $f$
DECLARE
  v_own pg_catalog.name;
  v_stmt pg_catalog.text;
BEGIN
  SELECT q.own, q.stmt INTO v_own, v_stmt FROM pg_temp.dbbk_${id}_pending q;
  IF FOUND THEN
    DELETE FROM pg_temp.dbbk_${id}_pending;
    PERFORM ${p}_as(v_own, v_stmt);
    DROP TABLE pg_temp.${stage};
  END IF;
  PERFORM ${p}_restore();
END
$f$;

-- ALTER TABLE ... ADD CONSTRAINT ... CHECK: checking the existing rows runs the
-- constraint's code, as the table owner.
CREATE FUNCTION ${p}_alter(p_schema pg_catalog.text, p_rel pg_catalog.text, p_stmt pg_catalog.text) RETURNS void
LANGUAGE plpgsql AS $f$
DECLARE
  v_t record;
BEGIN
  v_t := ${p}_owner(p_schema, p_rel);
  PERFORM ${p}_snap();
  IF v_t.v_own = CURRENT_USER THEN
    EXECUTE p_stmt;
  ELSE
    PERFORM ${p}_as(v_t.v_own, p_stmt);
  END IF;
  PERFORM ${p}_restore();
END
$f$;
`;
}
