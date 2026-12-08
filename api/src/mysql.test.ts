// MySQL 连接池配置的回归测试（2026-12 聊天压测后）。
//
// 背景：mysql2 默认 waitForConnections=false，池满时直接抛 "No connections available"；
// 聊天回合启动阶段会连续拿多次连接，真实 chaoxi 10 并发就能把 10 条池打满。
// 只把排队打开（池仍 10）后，假 LLM 压测 10/30/50/100 全部通过。
import { afterEach, describe, expect, it } from 'vitest';
import { createMysqlPool } from './mysql.js';

const pools: Array<ReturnType<typeof createMysqlPool>> = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.end().catch(() => undefined)));
});

describe('createMysqlPool', () => {
  it('池满时排队（waitForConnections=true），连接上限仍是 10', () => {
    const pool = createMysqlPool('mysql://user:pass@127.0.0.1:3306/fcloud');
    pools.push(pool);
    expect(pool.pool.config.waitForConnections).toBe(true);
    expect(pool.pool.config.connectionLimit).toBe(10);
  });
});
