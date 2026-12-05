import { createPool } from 'mysql2/promise';

export function isDuplicateKeyError(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY';
}

export function createMysqlPool(mysqlUrl: string) {
  return createPool({
    uri: mysqlUrl,
    connectTimeout: 1500,
    waitForConnections: false,
    multipleStatements: false,
    timezone: 'Z',
  });
}
