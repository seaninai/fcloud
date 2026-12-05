import { describe, expect, it } from 'vitest';
import { MigrationError } from './migration-error.js';

const password = "sample@/password'fragment";
const encoded = encodeURIComponent(password);
const mysqlUrl = `mysql://sample-user:${encoded}@db.example.invalid:3306/fcloud`;
const fileFailure = 'Migration 002_sample.sql failed. MySQL may have applied some DDL before recording the migration.';

describe('migration diagnostics', () => {
  it('preserves useful driver details for a failed SQL file', () => {
    const error = new MigrationError(fileFailure, {
      code: 'ER_PARSE_ERROR',
      errno: 1064,
      sqlMessage: "You have an error in your SQL syntax near 'BOGUS' at line 2",
    }, mysqlUrl);

    expect(error.message).toBe(
      `${fileFailure} code=ER_PARSE_ERROR errno=1064 sqlMessage=You have an error in your SQL syntax near 'BOGUS' at line 2`,
    );
  });

  it('keeps connection URLs, plaintext and encoded passwords, and raw SQL out of diagnostics', () => {
    const sql = 'CREATE TABLE private_sql_marker (id INT)';
    const lowerEscapes = encoded.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());
    const error = new MigrationError(fileFailure, {
      code: 'ER_PARSE_ERROR',
      errno: 1064,
      sqlMessage: `Invalid syntax. URL ${mysqlUrl}; plain ${password}; encoded ${encoded}; lower ${lowerEscapes}; statement ${sql}\r\n`,
      sql,
      message: 'raw-message-marker',
      cause: new Error('cause-marker'),
      stack: 'stack-marker',
    }, mysqlUrl);

    expect(error.message).toContain('code=ER_PARSE_ERROR errno=1064 sqlMessage=Invalid syntax.');
    for (const secret of [mysqlUrl, 'db.example.invalid', password, encoded, lowerEscapes, sql, 'private_sql_marker', 'raw-message-marker', 'cause-marker', 'stack-marker', '\n']) {
      expect(error.message).not.toContain(secret);
    }
  });

  it('omits generic driver text on a connection-stage failure', () => {
    const error = new MigrationError('Unable to connect to MySQL.', {
      code: 'ECONNREFUSED',
      errno: -4078,
      message: `Sensitive connection URL ${mysqlUrl}`,
    }, mysqlUrl);

    expect(error.message).toBe('Unable to connect to MySQL. code=ECONNREFUSED errno=-4078');
  });

  it('redacts complete URLs when the password matches the scheme', () => {
    const urlWithSchemePassword = 'mysql://first:mysql@first.example.invalid/fcloud';
    const anotherUrl = 'mysql://second:other@second.example.invalid/fcloud';
    const error = new MigrationError(fileFailure, {
      sqlMessage: `Invalid URLs ${urlWithSchemePassword} and ${anotherUrl} (retry).`,
    }, urlWithSchemePassword);

    expect(error.message).toBe(`${fileFailure} sqlMessage=Invalid URLs [redacted URL] and [redacted URL] (retry).`);
  });

  it('redacts decoded URLs that include a password with spaces or quotes', () => {
    const url = 'mysql://first:two%20%22words@first.example.invalid/fcloud';
    const decoded = decodeURIComponent(url);
    const anotherUrl = 'mysql://second:two "words@second.example.invalid/fcloud';
    const error = new MigrationError(fileFailure, {
      sqlMessage: `Invalid URLs ${decoded} and ${anotherUrl} (retry).`,
    }, url);

    expect(error.message).toBe(`${fileFailure} sqlMessage=Invalid URLs [redacted URL] and [redacted URL] (retry).`);
  });
});
