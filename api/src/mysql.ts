import { createPool } from 'mysql2/promise';

export function isDuplicateKeyError(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY';
}

export function createMysqlPool(mysqlUrl: string) {
  return createPool({
    uri: mysqlUrl,
    connectTimeout: 1500,
    // 聊天回合启动阶段会连续拿多次连接（用户限额、记忆、历史、SSE 归属校验）。
    // 默认 mysql2 的 waitForConnections=false 在池满时直接抛 "No connections available"，
    // 真实 chaoxi 10 并发就会出现整轮失败；改成排队后，池仍只有 10 条，但突发只是变慢。
    // 2026-12 假 LLM 压测：只改这一行，10/30/50/100 并发从 70–90% 失败变成 100% 成功。
    waitForConnections: true,
    connectionLimit: 10,
    multipleStatements: false,
    timezone: 'Z',
  });
}
