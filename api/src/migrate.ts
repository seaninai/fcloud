import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'mysql2/promise';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { ConfigurationError, loadLocalEnvironment, parseMysqlConfig } from './config.js';
import { MigrationError } from './migration-error.js';

const directory = fileURLToPath(new URL('../../db/migrations/', import.meta.url));

async function migrate(): Promise<void> {
  loadLocalEnvironment();
  const { mysqlUrl } = parseMysqlConfig(process.env);
  const entries = await readdir(directory, { withFileTypes: true });
  const migrations = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();

  let connection: Connection | undefined;
  let migrationFailed = false;
  try {
    connection = await createConnection({ uri: mysqlUrl, connectTimeout: 5000, multipleStatements: true });
    // The named lock is scoped to the current schema and released when this session ends.
    const [lock] = await connection.query<(RowDataPacket & { acquired: number })[]>(
      "SELECT GET_LOCK(SHA2(CONCAT('fcloud:migrate:', DATABASE()), 256), 30) AS acquired",
    );
    if (lock[0]?.acquired !== 1) throw new MigrationError('Unable to acquire the MySQL migration lock.');

    await connection.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name VARCHAR(255) NOT NULL PRIMARY KEY,
        applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `);
    const [rows] = await connection.query<(RowDataPacket & { name: string })[]>('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map(({ name }) => name));
    let count = 0;
    for (const name of migrations) {
      if (applied.has(name)) continue;
      try {
        const sql = await readFile(join(directory, name), 'utf8');
        // MySQL DDL commits implicitly. Migration SQL must tolerate resuming after interrupted DDL.
        await connection.query(sql);
        await connection.execute('INSERT INTO schema_migrations (name) VALUES (?)', [name]);
      } catch (error) {
        throw new MigrationError(
          `Migration ${name} failed. MySQL may have applied some DDL before recording the migration.`,
          error,
          mysqlUrl,
        );
      }
      count++;
      console.info(`Applied ${name}.`);
    }
    console.info(`${count} migration(s) applied.`);
  } catch (error) {
    migrationFailed = true;
    if (error instanceof MigrationError) throw error;
    const message = connection ? 'MySQL migration failed.' : 'Unable to connect to MySQL.';
    throw new MigrationError(message, error, mysqlUrl);
  } finally {
    try {
      await connection?.end();
    } catch (error) {
      if (!migrationFailed) throw new MigrationError('Unable to close the MySQL connection.', error, mysqlUrl);
    }
  }
}

migrate().catch((error: unknown) => {
  const safe = error instanceof ConfigurationError || error instanceof MigrationError;
  console.error(safe ? error.message : 'MySQL migration failed.');
  process.exitCode = 1;
});
