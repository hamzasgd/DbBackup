import { describe, expect, it } from 'vitest';
import { statementRefusal } from './mcp-statement';
import type { MaskConfig } from './mcp-mask';

const config: MaskConfig = {
  rules: [
    { table: 'shop_data', column: 'contact_email', mode: 'MASK' },
    { table: 'customers', column: 'email', mode: 'MASK' },
    { table: 'session', column: 'access_token', mode: 'MASK' },
    { table: 'shops', column: 'api_secret', mode: 'HIDE' },
  ],
  patterns: true,
};

const refused = (sql: string, c: MaskConfig = config) => statementRefusal(sql, c);

describe('a starred column', () => {
  it('can be selected on its own, by any name', () => {
    for (const sql of [
      'SELECT contact_email FROM shop_data',
      'SELECT s.contact_email FROM shop_data s',
      'SELECT `contact_email` AS e, id FROM shop_data LIMIT 5',
      'SELECT DISTINCT email FROM customers',
      'SELECT * FROM shop_data',
      'SELECT c.*, o.total FROM customers c JOIN orders o ON o.customer_id = c.id ORDER BY o.total DESC',
      'SELECT access_token FROM session WHERE id = 1',
      'EXPLAIN SELECT email FROM customers',
    ]) expect(refused(sql), sql).toBeNull();
  });

  it('can be compared with a whole value', () => {
    for (const sql of [
      "SELECT id FROM customers WHERE email = 'a@b.co'",
      "SELECT id, email FROM customers WHERE email IN ('a@b.co', 'c@d.co') AND id > 5",
      'SELECT id FROM customers WHERE email IS NULL OR email IS NOT NULL',
      "SELECT o.id FROM orders o JOIN customers c ON c.id = o.customer_id AND c.email = 'a@b.co'",
      "SELECT id FROM orders WHERE customer_id IN (SELECT id FROM customers WHERE email = 'a@b.co')",
      "DELETE FROM customers WHERE email = 'a@b.co'",
      "UPDATE customers SET note = 'x' WHERE email = 'a@b.co'",
    ]) expect(refused(sql), sql).toBeNull();
  });

  // The statement that showed the hole: the value came back whole, only backwards
  it('is refused inside REVERSE', () => {
    expect(refused('SELECT REVERSE(contact_email) FROM shop_data')).toMatch(/`shop_data`\.`contact_email` is starred for AI access/);
    expect(refused('SELECT REVERSE(access_token) FROM session')).toMatch(/`session`\.`access_token` is starred/);
  });

  it('is refused inside any function or expression', () => {
    for (const fn of [
      'HEX(email)', 'UNHEX(HEX(email))', 'SUBSTRING(email, 1, 6)', 'SUBSTR(email, 2)', 'LEFT(email, 3)', 'RIGHT(email, 3)', 'MID(email, 2, 2)',
      'CAST(email AS CHAR)', 'CONVERT(email USING utf8mb4)', 'TO_BASE64(email)', 'MD5(email)', 'SHA1(email)', 'SHA2(email, 256)',
      'CHAR_LENGTH(email)', 'LOCATE(\'a\', email)', 'INSTR(email, \'a\')', 'ASCII(email)', 'ORD(email)', 'REPLACE(email, \'@\', \' at \')',
      'LOWER(email)', 'UPPER(email)', 'CONCAT(email, \'\')', 'JSON_OBJECT(\'e\', email)', 'JSON_ARRAYAGG(email)', 'COUNT(email)',
      'GROUP_CONCAT(email)', 'email + 0', 'email IS NULL', 'IF(email = \'a@b.co\', 1, 0)', 'CASE WHEN email = \'a\' THEN 1 END',
      '(SELECT email)', 'MAX(c.email)',
    ]) expect(refused(`SELECT ${fn} AS x FROM customers c`), fn).toMatch(/is starred for AI access/);
  });

  it('is refused where it would be found out a piece at a time', () => {
    for (const where of [
      "email LIKE 'a%'", "email NOT LIKE 'a%'", "email REGEXP '^a'", "email RLIKE '^a'", "email > 'm'", "email < 'm'", "email >= 'm'",
      "email BETWEEN 'a' AND 'b'", "email != 'a@b.co'", 'email = other', "'a@b.co' = email", "LEFT(email, 1) = 'a'", "email = CONCAT('a', '@b.co')",
      "email IN (SELECT 'a@b.co')", "(email = 'a@b.co') = 1", "NOT (email = 'a@b.co')", "email = 'a' COLLATE utf8mb4_bin IS TRUE",
    ]) expect(refused(`SELECT id FROM customers WHERE ${where}`), where).not.toBeNull();
  });

  it('is refused in ORDER BY, GROUP BY, HAVING and joins', () => {
    for (const sql of [
      'SELECT id FROM customers ORDER BY email',
      'SELECT id, email FROM customers ORDER BY 2',
      'SELECT * FROM customers ORDER BY 2',
      'SELECT email, COUNT(*) FROM customers GROUP BY email',
      'SELECT email, COUNT(*) FROM customers GROUP BY 1',
      "SELECT id FROM customers GROUP BY id HAVING MAX(email) > 'm'",
      'SELECT a.id FROM customers a JOIN staff b ON a.email = b.email',
      'SELECT a.id FROM customers a JOIN staff b USING (email)',
      'SELECT ROW_NUMBER() OVER (ORDER BY email) FROM customers',
    ]) expect(refused(sql), sql).toMatch(/is starred for AI access/);
  });

  it('is refused through a subquery, a CTE or a UNION', () => {
    for (const sql of [
      'SELECT x FROM (SELECT email AS x FROM customers) d',
      'SELECT REVERSE(x) FROM (SELECT email AS x FROM customers) d',
      'WITH d AS (SELECT email AS x FROM customers) SELECT x FROM d',
      "SELECT 'a' AS x UNION ALL SELECT email FROM customers",
      "SELECT email FROM customers UNION SELECT 'a'",
      'SELECT (SELECT email FROM customers LIMIT 1) AS x',
      'SELECT id FROM orders WHERE note = (SELECT email FROM customers LIMIT 1)',
    ]) expect(refused(sql), sql).toMatch(/is starred for AI access/);
  });

  it('is refused when * would carry it under another name', () => {
    for (const sql of [
      'SELECT * FROM (SELECT * FROM customers) d',
      'WITH d (a, b) AS (SELECT * FROM customers) SELECT REVERSE(b) FROM d',
      'SELECT 1 AS a, 2 AS b UNION ALL SELECT * FROM customers',
      'SELECT d.* FROM (SELECT c.* FROM customers c JOIN orders o ON o.customer_id = c.id) d',
      'INSERT INTO scratch SELECT * FROM customers',
    ]) expect(refused(sql), sql).toMatch(/cannot be read with \*|could not be read/);
    // A table without a rule is not held back
    expect(refused('SELECT d.* FROM (SELECT * FROM orders) d')).toBeNull();
    expect(refused('SELECT d.* FROM (SELECT o.* FROM orders o JOIN customers c ON c.id = o.customer_id) d')).toBeNull();
  });

  it('is refused when a statement would write or carry it away', () => {
    for (const sql of [
      'UPDATE customers SET note = email WHERE id = 1',
      "UPDATE customers SET email = 'x' WHERE id = 1",
      'INSERT INTO scratch (v) SELECT email FROM customers',
      'SELECT email INTO @e FROM customers LIMIT 1',
      'CREATE TABLE scratch AS SELECT email FROM customers',
      'SET @e = (SELECT email FROM customers LIMIT 1)',
    ]) expect(refused(sql), sql).not.toBeNull();
  });

  it('is told apart from a column of the same name in another table', () => {
    expect(refused('SELECT UPPER(email) FROM staff')).toBeNull();
    expect(refused('SELECT UPPER(s.email) FROM staff s JOIN customers c ON c.staff_id = s.id')).toBeNull();
    expect(refused('SELECT UPPER(c.email) FROM staff s JOIN customers c ON c.staff_id = s.id')).toMatch(/is starred/);
    // No table named: it may be the starred one
    expect(refused('SELECT UPPER(email) FROM staff s JOIN customers c ON c.staff_id = s.id')).toMatch(/is starred/);
    expect(refused('SELECT UPPER(email) FROM staff', { rules: [{ table: '*', column: 'email', mode: 'MASK' }], patterns: false })).toMatch(/`email` is starred/);
  });

  it('may stand in a string, which is only text', () => {
    expect(refused("SELECT id FROM events WHERE channel = 'email'")).toBeNull();
    expect(refused("SELECT id, email FROM customers WHERE source = 'email' AND email = 'a@b.co'")).toBeNull();
  });
});

describe('a starred column under another name', () => {
  it('is refused wherever the name it is given is used', () => {
    for (const sql of [
      "SELECT id, email AS e FROM customers HAVING e LIKE 'a%'",
      "SELECT id, email AS e FROM customers HAVING e = 'a@b.co'",
      'SELECT id, email AS e FROM customers ORDER BY e',
      'SELECT id, email e FROM customers ORDER BY LEFT(e, 1)',
      'SELECT id, c.email AS e FROM customers c GROUP BY e',
      'SELECT id, email AS `E` FROM customers ORDER BY e DESC',
      'SELECT id, email e, ROW_NUMBER() OVER (ORDER BY e) FROM customers',
    ]) expect(refused(sql), sql).toMatch(/starred for AI access/);
  });

  it('is refused when sorted by its number outside the brackets', () => {
    expect(refused('(SELECT id, email FROM customers) ORDER BY 2 LIMIT 3')).toMatch(/starred for AI access/);
    expect(refused('(SELECT id, total FROM orders) ORDER BY 2 LIMIT 3')).toBeNull();
  });

  it('is refused where the database would answer it as an expression', () => {
    for (const sql of [
      'SELECT email COLLATE utf8mb4_bin FROM customers',
      'SELECT email COLLATE utf8mb4_bin AS email FROM customers',
      'SELECT BINARY email FROM customers',
      'SELECT id FROM (SELECT BINARY email FROM customers) t',
      "SELECT id FROM customers WHERE email COLLATE utf8mb4_general_ci = 'a@b.co'",
    ]) expect(refused(sql), sql).toMatch(/starred for AI access/);
  });

  it('leaves the name of another column alone', () => {
    for (const sql of [
      'SELECT id, total AS t FROM orders ORDER BY t',
      'SELECT id, email AS e, total AS t FROM customers ORDER BY t',
      // WHERE reads the table's column, never a name from the select list
      'SELECT `email` AS id, id AS email FROM customers WHERE id = 1',
      'SELECT c.email AS id, o.total FROM customers c JOIN orders o ON o.customer_id = c.id AND o.id = 4',
      "SELECT name COLLATE utf8mb4_bin FROM customers WHERE name = 'a'",
    ]) expect(refused(sql), sql).toBeNull();
  });
});

describe('column statistics', () => {
  it('are refused: a histogram holds values of the column', () => {
    for (const sql of [
      "SELECT HISTOGRAM FROM information_schema.COLUMN_STATISTICS WHERE TABLE_NAME = 'customers'",
      'SELECT * FROM `information_schema`.`column_statistics`',
      'SELECT id FROM orders WHERE id IN (SELECT 1 FROM information_schema.COLUMN_STATISTICS)',
    ]) expect(refused(sql), sql).toMatch(/COLUMN_STATISTICS cannot be read/);
    expect(refused("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_NAME = 'customers'")).toBeNull();
  });
});

describe('a statement that cannot be checked', () => {
  it('is refused', () => {
    for (const sql of [
      'SELECT /*! REVERSE(email), */ id FROM customers',
      'SELECT /*M!100000 REVERSE(email), */ id FROM customers',
      "PREPARE q FROM 'SELECT REVERSE(email) FROM customers'",
      'EXECUTE q',
      'SELECT 1; SELECT 2',
      'SET @a = 1',
      'CALL anything()',
      'HANDLER customers OPEN',
      'TABLE customers',
      'SELECT FROM WHERE',
      'SHOW TABLES WHERE (SELECT COUNT(*) FROM customers WHERE email LIKE \'a%\') > 0',
    ]) expect(refused(sql), sql).toMatch(/every statement is checked first|is starred for AI access/);
  });

  it('is run for an access without rules', () => {
    expect(statementRefusal('PREPARE q FROM \'SELECT 1\'', undefined)).toBeNull();
    expect(statementRefusal('SELECT REVERSE(email) FROM customers', { rules: [], patterns: true })).toBeNull();
  });
});

describe('what tells of tables, not of what is in them', () => {
  it('is let through', () => {
    for (const sql of ['SHOW FULL TABLES', 'SHOW CREATE TABLE `customers`', 'SHOW COLUMNS FROM customers', 'SHOW INDEX FROM customers', 'DESCRIBE customers'])
      expect(refused(sql), sql).toBeNull();
  });
});

describe('a hidden column', () => {
  it('is refused as before, wherever it is named', () => {
    expect(refused('SELECT api_secret FROM shops')).toMatch(/hidden from AI access/);
    expect(refused('SELECT id FROM shops WHERE api_secret IS NULL')).toMatch(/hidden from AI access/);
    expect(refused('SELECT * FROM shops')).toBeNull();
    expect(refused('SELECT d.* FROM (SELECT * FROM shops) d')).toMatch(/cannot be read with \*/);
  });
});

describe('ordinary statements of an access with rules', () => {
  it('still run', () => {
    for (const sql of [
      'SELECT COUNT(*) FROM customers',
      'SELECT id, created_at FROM customers ORDER BY created_at DESC LIMIT 10',
      "SELECT DATE(created_at) AS d, COUNT(*) AS n FROM orders WHERE status = 'paid' GROUP BY DATE(created_at) ORDER BY 1",
      'SELECT o.id, SUM(i.qty * i.price) AS total FROM orders o JOIN items i ON i.order_id = o.id GROUP BY o.id HAVING total > 100',
      "SELECT JSON_EXTRACT(meta, '$.plan') AS plan, COUNT(*) FROM shops GROUP BY plan",
      'WITH recent AS (SELECT id, customer_id FROM orders ORDER BY id DESC LIMIT 100) SELECT c.id, c.email FROM customers c JOIN recent r ON r.customer_id = c.id',
      'SELECT id FROM orders WHERE customer_id IN (SELECT id FROM customers WHERE created_at > NOW() - INTERVAL 7 DAY)',
      'SELECT t.id, ROW_NUMBER() OVER (PARTITION BY t.shop_id ORDER BY t.id) AS n FROM orders t',
    ]) expect(refused(sql), sql).toBeNull();
  });
});
