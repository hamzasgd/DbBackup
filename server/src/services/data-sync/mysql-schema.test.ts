import { describe, it, expect } from 'vitest';
import { assertAdditive, createTableStatement } from './mysql-schema';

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
