import { describe, it, expect } from 'vitest';
import { assertAdditive, createTableStatement, quotingOf } from './mysql-schema';

describe('assertAdditive (no statement that can lose data reaches the target)', () => {
  it('allows creating tables and adding columns, indexes and foreign keys', () => {
    expect(() => assertAdditive('CREATE TABLE IF NOT EXISTS `t` (`id` int NOT NULL, PRIMARY KEY (`id`))')).not.toThrow();
    expect(() => assertAdditive("ALTER TABLE `t` ADD COLUMN `a` varchar(30) NOT NULL DEFAULT 'x, DROP y' AFTER `id`, ADD KEY `k` (`a`,`id`)")).not.toThrow();
    expect(() => assertAdditive('ALTER TABLE `t` ADD CONSTRAINT `f` FOREIGN KEY (`p`) REFERENCES `parent` (`id`) ON DELETE CASCADE')).not.toThrow();
  });

  it('refuses anything that drops, changes or renames', () => {
    for (const sql of [
      'ALTER TABLE `t` DROP COLUMN `a`',
      'ALTER TABLE `t` MODIFY COLUMN `a` int',
      'ALTER TABLE `t` ADD COLUMN `b` int, DROP COLUMN `a`',
      'ALTER TABLE `t` ADD KEY `k` (`a`), MODIFY `a` int',
      'ALTER TABLE `t` RENAME TO `u`',
      'DROP TABLE `t`',
      'TRUNCATE TABLE `t`',
      'CREATE TABLE `t` (`id` int)',
      'ALTER TABLE `t` CHANGE `a` `b` int',
    ]) expect(() => assertAdditive(sql), sql).toThrow(/not purely additive/);
  });
});

describe('assertAdditive reads the statement as the target does', () => {
  it('refuses a comment outside a string, where a quote would hide the clauses after it', () => {
    for (const sql of [
      "ALTER TABLE `t` ADD KEY ```` (id)/*'*/,DROP COLUMN pw,ADD KEY k(id)#` int DEFAULT NULL",
      "ALTER TABLE `t` ADD KEY `k` (id) /* ' */, DROP COLUMN pw, ADD KEY `j` (id) /* ' */",
      "ALTER TABLE `t` ADD KEY `k` (id) # ', DROP COLUMN pw",
      "ALTER TABLE `t` ADD KEY `k` (id) -- ', DROP COLUMN pw",
      'ALTER TABLE `t` ADD KEY `k` (id) /*!50000 , DROP COLUMN pw */',
      'ALTER TABLE `t` ADD KEY `k` (id); DROP TABLE `t`',
    ]) expect(() => assertAdditive(sql), sql).toThrow(/not purely additive/);
  });

  it('follows backslash escapes in strings, unless the target has NO_BACKSLASH_ESCAPES', () => {
    const escaped = "ALTER TABLE `t` ADD COLUMN `a` int COMMENT 'it\\'s, DROP COLUMN pw' AFTER `id`";
    expect(() => assertAdditive(escaped)).not.toThrow();
    // There the string ends at the second quote, and what follows is a clause
    expect(() => assertAdditive("ALTER TABLE `t` ADD COLUMN `a` int COMMENT 'x\\', DROP COLUMN pw, ADD COLUMN `b` int COMMENT 'y'", { noBackslashEscapes: true }))
      .toThrow(/not purely additive/);
    // Read with escapes, the same text hides the DROP in a string that never ends
    expect(() => assertAdditive("ALTER TABLE `t` ADD COLUMN `a` int COMMENT 'x\\', DROP COLUMN pw")).toThrow(/not purely additive/);
  });

  it('reads "..." as a name with ANSI_QUOTES', () => {
    const sql = 'ALTER TABLE `t` ADD COLUMN `a` int DEFAULT "x\\", DROP COLUMN pw, ADD COLUMN `b` varchar(9) DEFAULT "y"';
    expect(() => assertAdditive(sql, quotingOf('ANSI_QUOTES,STRICT_TRANS_TABLES'))).toThrow(/not purely additive/);
    expect(quotingOf('STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES')).toEqual({ noBackslashEscapes: true, ansiQuotes: false });
  });

  it('keeps the version comments SHOW CREATE TABLE writes in a definition', () => {
    expect(() => assertAdditive('ALTER TABLE `t` ADD KEY `k` (`a`) /*!80000 INVISIBLE */, ADD COLUMN `b` int DEFAULT NULL /*!80023 INVISIBLE */ AFTER `a`')).not.toThrow();
    expect(() => assertAdditive('ALTER TABLE `t` ADD CONSTRAINT `c` CHECK ((`a` > 0)) /*!80016 NOT ENFORCED */')).not.toThrow();
  });

  it('refuses a quote or parenthesis that is left open', () => {
    expect(() => assertAdditive("ALTER TABLE `t` ADD COLUMN `a` int COMMENT 'x")).toThrow(/not purely additive/);
    expect(() => assertAdditive('ALTER TABLE `t` ADD KEY `k` (`a`')).toThrow(/not purely additive/);
    expect(() => assertAdditive('ALTER TABLE `t` ADD KEY `k` (`a`)), DROP COLUMN pw, ADD KEY j ((`a`)')).toThrow(/not purely additive/);
  });
});

describe('createTableStatement (a missing table, from the source\'s SHOW CREATE TABLE)', () => {
  it('creates that table only if it does not exist', () => {
    expect(createTableStatement('orders', 'CREATE TABLE `orders` (\n  `id` int NOT NULL,\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB'))
      .toBe('CREATE TABLE IF NOT EXISTS `orders` (\n  `id` int NOT NULL,\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB');
    expect(createTableStatement('we`ird', 'CREATE TABLE `we``ird` (`id` int)')).toBe('CREATE TABLE IF NOT EXISTS `we``ird` (`id` int)');
  });

  it('refuses text from the source that is not a CREATE TABLE of the same table', () => {
    for (const text of [
      'DROP DATABASE `dummy_unrelated_db`',
      'CREATE TABLE `other` (`id` int)',
      'CREATE TABLE `orders_x` (`id` int)',
      'CREATE OR REPLACE TABLE `orders` (`id` int)',
      'CREATE TABLE IF NOT EXISTS `orders` (`id` int)', // the source never prints this form
      '',
      undefined,
    ]) expect(() => createTableStatement('orders', text), String(text)).toThrow(/Refused/);
  });
});
