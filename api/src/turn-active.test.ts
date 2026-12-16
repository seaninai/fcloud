// 刷新续接回合的 Redis 指针（turn-active:<conversationId> = turnId）。
//
// 覆盖：
//   1. 创建回合时写指针（SET EX，TTL = LIMITS.turnActiveTtlSeconds）
//   2. 回合结束 compare-and-delete：旧回合删不掉新回合的指针
//   3. 会话详情返回 activeTurnId（没有则 null），删除会话时清掉指针
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { LIMITS, REDIS_KEYS } from '@fcloud/shared';
import { buildApp } from './app.js';
import { registerAuthRoutes } from './auth.js';
import { registerConversationTaskRoutes } from './conversations.js';
import { clearTurnActive, forgetTurnActive, markTurnActive, readActiveTurnId } from './turn-active.js';

const conversationId = '01jf3k8m2q7v9w0x4y5z6a7b8c';
const otherConversationId = '01jf3k8m2q7v9w0x4y5z6a7b8d';
const turnId = '01jf3k8m2q7v9w0x4y5z6a7b8e';
const token = 'a'.repeat(43);

/** 内存 Redis：实现本文件用到的 get / set / eval / del，eval 按 Lua 的语义做 compare-and-delete。 */
function fakeRedis(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const sets: Array<{ key: string; value: string; ex: string; ttl: number }> = [];
  const dels: string[] = [];
  const client = {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async set(key: string, value: string, ex: string, ttl: number) {
      store.set(key, value);
      sets.push({ key, value, ex, ttl });
      return 'OK';
    },
    async eval(_script: string, _numKeys: number, key: string, expected: string) {
      // 与 Lua 脚本等价：值仍是 expected 才 DEL
      if (store.get(key) === expected) {
        store.delete(key);
        return 1;
      }
      return 0;
    },
    async del(key: string) {
      const removed = store.delete(key);
      dels.push(key);
      return removed ? 1 : 0;
    },
  };
  return { redis: client as unknown as Redis, store, sets, dels };
}

describe('markTurnActive：写指针 + TTL', () => {
  it('key 是共享常量 turn-active:<conversationId>，值是 turnId，带 EX 2 小时', async () => {
    const { redis, sets } = fakeRedis();
    await markTurnActive(redis, conversationId, turnId);
    expect(sets).toEqual([{
      key: REDIS_KEYS.turnActive(conversationId),
      value: turnId,
      ex: 'EX',
      ttl: LIMITS.turnActiveTtlSeconds,
    }]);
    expect(LIMITS.turnActiveTtlSeconds).toBe(2 * 3600);
  });

  it('readActiveTurnId 只认合法 id：脏值返回 null', async () => {
    const { redis } = fakeRedis({ [REDIS_KEYS.turnActive(conversationId)]: 'not-a-turn-id' });
    expect(await readActiveTurnId(redis, conversationId)).toBeNull();
  });
});

describe('clearTurnActive：compare-and-delete', () => {
  it('值仍是本回合时删除', async () => {
    const { redis, store } = fakeRedis({ [REDIS_KEYS.turnActive(conversationId)]: turnId });
    expect(await clearTurnActive(redis, conversationId, turnId)).toBe(true);
    expect(store.has(REDIS_KEYS.turnActive(conversationId))).toBe(false);
  });

  it('旧回合不删新回合：key 已指向新 turn 时旧回合的清理是 no-op', async () => {
    const newer = '01jf3k8m2q7v9w0x4y5z6a7b8f';
    const { redis, store } = fakeRedis({ [REDIS_KEYS.turnActive(conversationId)]: newer });
    expect(await clearTurnActive(redis, conversationId, turnId)).toBe(false);
    expect(store.get(REDIS_KEYS.turnActive(conversationId))).toBe(newer);
  });

  it('key 已被 TTL 清掉时也是 no-op（返回 false，不抛）', async () => {
    const { redis } = fakeRedis();
    expect(await clearTurnActive(redis, conversationId, turnId)).toBe(false);
  });
});

describe('forgetTurnActive：删除会话时无条件清指针', () => {
  it('DEL 对应 key', async () => {
    const { redis, store, dels } = fakeRedis({ [REDIS_KEYS.turnActive(conversationId)]: turnId });
    await forgetTurnActive(redis, conversationId);
    expect(dels).toEqual([REDIS_KEYS.turnActive(conversationId)]);
    expect(store.has(REDIS_KEYS.turnActive(conversationId))).toBe(false);
  });
});

// ---------- 会话详情 / 删除路由（fake MySQL + fake Redis，不启真服务） ----------

const now = new Date('2026-12-07T00:00:00.000Z');
const userRow = { id: 7, email: 'user@example.test', role: 'user', created_at: now };
const conversationRow = { id: conversationId, title: '会话', incognito: 0, created_at: now, updated_at: now };

interface MysqlCall { sql: string; params: unknown[] }

/**
 * 只回答会话详情 / 删除会话用到的 SQL 的 MySQL 替身。
 * 详情路由走 inTransaction：pool.getConnection() 返回同一套 execute。
 */
function fakeMysql() {
  const calls: MysqlCall[] = [];
  async function execute(sql: string, params: unknown[] = []): Promise<[RowDataPacket[] | { affectedRows: number }]> {
    calls.push({ sql, params });
    if (/FROM users WHERE id = \?/.test(sql)) return [[userRow] as unknown as RowDataPacket[]];
    if (/FROM conversations WHERE/.test(sql) && /deleted_at IS NULL/.test(sql)) {
      return [([conversationRow] as unknown as RowDataPacket[])];
    }
    if (/FROM messages WHERE conversation_id/.test(sql)) return [[]];
    if (/FROM tasks t WHERE conversation_id/.test(sql)) return [[]];
    if (/UPDATE conversations SET deleted_at/.test(sql)) return [{ affectedRows: 1 }];
    throw new Error(`unexpected SQL: ${sql}`);
  }
  const connection = {
    execute,
    beginTransaction: async () => undefined,
    commit: async () => undefined,
    rollback: async () => undefined,
    release: () => undefined,
  };
  const pool = { execute, getConnection: async () => connection } as unknown as Pool;
  return { pool, calls };
}

function appWith(mysql: Pool, redis: Redis): FastifyInstance {
  const app = buildApp({ mysql: async () => {}, redis: async () => {}, rabbitmq: async () => {} });
  registerAuthRoutes(app, { mysql, redis, cookieSecure: false });
  registerConversationTaskRoutes(app, {
    mysql,
    redis,
    amqpUrl: 'amqp://unused',
    llm: { baseUrl: 'http://unused', apiKey: 'unused', model: 'unused', maxOutputTokens: 1 },
    dailyTokenBudget: 1,
    dailyTokenBudgetPerUser: 1,
    // 本文件只验证 turn-active 指针，不跑真实对话回合；附件链按「无 S3」挂载。
    uploads: { store: { list: async () => [] }, signer: null },
  });
  return app;
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('GET /api/conversations/:id：activeTurnId', () => {
  it('有活动回合时返回 turnId；没有时返回 null', async () => {
    const { pool } = fakeMysql();
    const { redis } = fakeRedis({
      [REDIS_KEYS.authSession(token)]: JSON.stringify({ userId: 7, role: 'user' }),
      [REDIS_KEYS.turnActive(conversationId)]: turnId,
    });
    const app = appWith(pool, redis);
    apps.push(app);

    const active = await app.inject({
      url: `/api/conversations/${conversationId}`,
      cookies: { fc_sess: token },
    });
    expect(active.statusCode).toBe(200);
    expect(active.json()).toMatchObject({
      conversation: { id: conversationId },
      messages: [],
      tasks: [],
      activeTurnId: turnId,
    });

    // 另一个会话没有指针 → null，不是 undefined（前端按「没有活动回合」处理）
    const idle = await app.inject({
      url: `/api/conversations/${otherConversationId}`,
      cookies: { fc_sess: token },
    });
    expect(idle.statusCode).toBe(200);
    expect((idle.json() as { activeTurnId: unknown }).activeTurnId).toBeNull();
  });
});

describe('DELETE /api/conversations/:id：清掉活动指针', () => {
  it('软删除成功后 DEL turn-active key', async () => {
    const { pool } = fakeMysql();
    const { redis, dels } = fakeRedis({
      [REDIS_KEYS.authSession(token)]: JSON.stringify({ userId: 7, role: 'user' }),
      [REDIS_KEYS.turnActive(conversationId)]: turnId,
    });
    const app = appWith(pool, redis);
    apps.push(app);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/conversations/${conversationId}`,
      cookies: { fc_sess: token },
    });
    expect(deleted.statusCode).toBe(204);
    expect(dels).toContain(REDIS_KEYS.turnActive(conversationId));
  });
});
