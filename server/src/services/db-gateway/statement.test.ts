import { describe, it, expect } from 'vitest';
import { changesOwnAccount } from './statement';

describe('changesOwnAccount', () => {
  it('sees a change of the password or name of the user the session runs as, however it is written', () => {
    for (const sql of [
      "SET PASSWORD = 'x'",
      "set password = PASSWORD('x')",
      "ALTER USER USER() IDENTIFIED BY 'x'",
      "ALTER USER IF EXISTS USER() IDENTIFIED BY 'x'",
      "ALTER USER CURRENT_USER() IDENTIFIED BY 'x'",
      "ALTER USER 'dbb_0a1b2c3d4e5f'@'10.0.0.5' IDENTIFIED BY 'x'",
      "RENAME USER CURRENT_USER TO 'a'@'%'",
      "/* x */ SET PASSWORD = 'x'",
      "-- x\nSET PASSWORD = 'x'",
      "# x\nSET PASSWORD = 'x'",
      "/*!80000 SET PASSWORD = 'x' */",
      "/*M!100000 SET PASSWORD = PASSWORD('x') */",
      "SELECT 1 /*!, 2 */; /*! ALTER USER USER() IDENTIFIED BY 'x' */",
      "SET/**/PASSWORD = 'x'",
      "SET\tPASSWORD\n= 'x'",
      "DO 1; SET PASSWORD = 'x'",
      "SELECT 'a;b'; ALTER USER USER() IDENTIFIED BY 'x'",
      "PREPARE s FROM 'ALTER USER USER() IDENTIFIED BY ''x'''",
      "PREPARE s FROM \"SET PASSWORD = 'x'\"",
      "PREPARE s FROM 'SET ' 'PASSWORD = ''x'''",
      "PREPARE s FROM CONCAT('ALTER ', 'USER USER() IDENTIFIED BY ''x''')",
      "EXECUTE IMMEDIATE 'SET PASSWORD = PASSWORD(''x'')'",
      "CREATE PROCEDURE p() BEGIN SET PASSWORD = PASSWORD('x'); END",
      "CREATE PROCEDURE p() SET PASSWORD = PASSWORD('x')",
      "CREATE DEFINER = CURRENT_USER PROCEDURE p() MODIFIES SQL DATA ALTER USER USER() IDENTIFIED BY 'x'",
      "CREATE EVENT e ON SCHEDULE EVERY 1 MINUTE DO SET PASSWORD = PASSWORD('x')",
      "CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW SET PASSWORD = PASSWORD('x')",
      "CREATE PROCEDURE p() l1: BEGIN IF 1 THEN ALTER USER USER() IDENTIFIED BY 'x'; END IF; END",
      // A backslash read either way: with NO_BACKSLASH_ESCAPES the string ends at the first quote
      "SELECT 'a\\'; SET PASSWORD = 'x'",
    ]) {
      expect(changesOwnAccount(sql), sql).toBe(true);
    }
  });

  it('lets through statements that only mention it', () => {
    for (const sql of [
      'SELECT 1',
      "SELECT 'SET PASSWORD' AS s",
      "INSERT INTO notes VALUES ('Please set password and alter user settings')",
      "UPDATE users SET password = 'x' WHERE id = 1",
      "UPDATE users u JOIN roles r ON (u.role = r.id) SET password = 'x'",
      'SELECT `SET PASSWORD` FROM t',
      "/* SET PASSWORD = 'x' */ SELECT 1",
      "-- SET PASSWORD = 'x'\nSELECT 1",
      'SELECT user, password FROM accounts',
      "CREATE PROCEDURE reset_pw(IN i INT) BEGIN UPDATE users SET password = '' WHERE id = i; END",
      'PREPARE s FROM @q',
    ]) {
      expect(changesOwnAccount(sql), sql).toBe(false);
    }
  });

  it('reads a long statement in linear time', () => {
    const big = `SELECT '${'a'.repeat(4 * 1024 * 1024)}'; ${' '.repeat(4 * 1024 * 1024)} PREPARE ${'x'.repeat(1024 * 1024)}`;
    const t = performance.now();
    expect(changesOwnAccount(big)).toBe(false);
    expect(changesOwnAccount(`${'/* */'.repeat(200_000)}${'-- \n'.repeat(200_000)}SET PASSWORD = 'x'`)).toBe(true);
    expect(performance.now() - t).toBeLessThan(2000);
  });
});
