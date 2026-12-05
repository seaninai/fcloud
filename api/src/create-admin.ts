import { randomBytes } from 'node:crypto';
import { ConfigurationError, loadLocalEnvironment, parseMysqlConfig } from './config.js';
import { createMysqlPool } from './mysql.js';
import { hashPassword, normalizeEmail } from './users.js';

async function createAdmin(): Promise<void> {
  const email = normalizeEmail(process.argv[2]);
  if (!email || process.argv.length !== 3) {
    throw new ConfigurationError('Usage: npm run -w api create-admin -- <email>');
  }

  loadLocalEnvironment();
  const { mysqlUrl } = parseMysqlConfig(process.env);
  const password = randomBytes(24).toString('base64url');
  const passwordHash = await hashPassword(password);
  const mysql = createMysqlPool(mysqlUrl);

  try {
    await mysql.execute(`
      INSERT INTO users (email, password_hash, role, created_at) VALUES (?, ?, 'admin', UTC_TIMESTAMP(3))
      ON DUPLICATE KEY UPDATE role = 'admin', password_hash = ?
    `, [email, passwordHash, passwordHash]);
  } finally {
    await mysql.end();
  }

  console.info(`Password: ${password}`);
}

createAdmin().catch((error: unknown) => {
  console.error(error instanceof ConfigurationError ? error.message : 'Unable to create the MySQL administrator.');
  process.exitCode = 1;
});
