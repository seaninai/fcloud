// issue #77：两级额度（全站总闸 + 按用户）。
//
// 这里测的是额度函数的判断口径与记账方式；「api 在提交阶段就拒绝、不建任务」
// 在 conversations.int.test.ts 的集成用例里验证（需要真 MySQL / Redis）。
//
// 用一个最小的内存 Redis 替身：只实现被调用的 get / incrby / expire / pipeline。
import { describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { REDIS_KEYS } from '@fcloud/shared';
import { overBudgetFor, overDailyBudget, overUserDailyBudget, recordTokens } from './chat-turn-runner.js';

interface FakeRedis {
  get(key: string): Promise<string | null>;
  incrby(key: string, n: number): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  pipeline(): { incrby(key: string, n: number): unknown; exec(): Promise<unknown> };
  store: Map<string, number>;
  expiries: Map<string, number>;
}

function fakeRedis(initial: Record<string, number> = {}): FakeRedis & Redis {
  const store = new Map<string, number>(Object.entries(initial));
  const expiries = new Map<string, number>();
  const client: FakeRedis = {
    store,
    expiries,
    async get(key) {
      const v = store.get(key);
      return v === undefined ? null : String(v);
    },
    async incrby(key, n) {
      const next = (store.get(key) ?? 0) + n;
      store.set(key, next);
      return next;
    },
    async expire(key, seconds) {
      if (!store.has(key)) return 0;
      expiries.set(key, seconds);
      return 1;
    },
    pipeline() {
      const ops: Array<[string, number]> = [];
      return {
        incrby(key: string, n: number) {
          ops.push([key, n]);
          return this;
        },
        async exec() {
          for (const [key, n] of ops) store.set(key, (store.get(key) ?? 0) + n);
          return [];
        },
      };
    },
  };
  return client as FakeRedis & Redis;
}

/** 今天的键日期（与实现同一个 UTC 口径）。 */
const today = (): string => {
  const now = new Date();
  return `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
};

describe('按用户额度（#77）', () => {
  it('刚好等于上限算超（>= limit），差一个不算', async () => {
    const redis = fakeRedis({ [REDIS_KEYS.tokensDailyPerUser(today(), 7)]: 100 });
    expect(await overUserDailyBudget(redis, 7, 101)).toBe(false);
    expect(await overUserDailyBudget(redis, 7, 100)).toBe(true);
    expect(await overUserDailyBudget(redis, 7, 99)).toBe(true);
  });

  it('没有记录的用户算 0（从未用过 / 键已过期）', async () => {
    const redis = fakeRedis();
    expect(await overUserDailyBudget(redis, 999, 1)).toBe(false);
  });

  it('只看自己的键：A 超额不影响 B', async () => {
    const redis = fakeRedis({ [REDIS_KEYS.tokensDailyPerUser(today(), 1)]: 500 });
    expect(await overUserDailyBudget(redis, 1, 500)).toBe(true);
    expect(await overUserDailyBudget(redis, 2, 500)).toBe(false);
  });

  it('昨天的键不影响今天（跨天重置由键名天然保证）', async () => {
    const redis = fakeRedis({ 'tokens:19990101:u:7': 99_999 });
    expect(await overUserDailyBudget(redis, 7, 100)).toBe(false);
  });
});

describe('全站总闸（#77）', () => {
  it('全站超额时，即使某个用户自己没超也要拦', async () => {
    const redis = fakeRedis({ [REDIS_KEYS.tokensDaily(today())]: 1_000 });
    expect(
      await overBudgetFor(redis, { userId: 1, globalLimit: 1_000, userLimit: 100_000 }),
    ).toBe(true);
  });

  it('全站没超但该用户超了 → 拦（只影响他）', async () => {
    const redis = fakeRedis({
      [REDIS_KEYS.tokensDaily(today())]: 10,
      [REDIS_KEYS.tokensDailyPerUser(today(), 5)]: 300,
    });
    expect(await overBudgetFor(redis, { userId: 5, globalLimit: 1_000, userLimit: 300 })).toBe(true);
    // 同一时刻另一个用户照常放行
    expect(await overBudgetFor(redis, { userId: 6, globalLimit: 1_000, userLimit: 300 })).toBe(false);
  });

  it('两个都没超 → 放行', async () => {
    const redis = fakeRedis({ [REDIS_KEYS.tokensDaily(today())]: 10 });
    expect(await overBudgetFor(redis, { userId: 1, globalLimit: 1_000, userLimit: 300 })).toBe(false);
  });

  it('overDailyBudget 仍按全站键判断（保留原语义）', async () => {
    const redis = fakeRedis({ [REDIS_KEYS.tokensDaily(today())]: 42 });
    expect(await overDailyBudget(redis, 43)).toBe(false);
    expect(await overDailyBudget(redis, 42)).toBe(true);
  });
});

describe('记账（#77）', () => {
  it('一次写全站与用户两个键，数值相同', async () => {
    const redis = fakeRedis();
    await recordTokens(redis, { promptTokens: 30, completionTokens: 12 }, 7);
    expect(redis.store.get(REDIS_KEYS.tokensDaily(today()))).toBe(42);
    expect(redis.store.get(REDIS_KEYS.tokensDailyPerUser(today(), 7))).toBe(42);
  });

  it('累计递增（两次调用相加）', async () => {
    const redis = fakeRedis();
    await recordTokens(redis, { promptTokens: 10, completionTokens: 0 }, 7);
    await recordTokens(redis, { promptTokens: 5, completionTokens: 5 }, 7);
    expect(redis.store.get(REDIS_KEYS.tokensDailyPerUser(today(), 7))).toBe(20);
  });

  it('给用户键设 TTL（键不会永久留着）', async () => {
    const redis = fakeRedis();
    await recordTokens(redis, { promptTokens: 10, completionTokens: 0 }, 7);
    const ttl = redis.expiries.get(REDIS_KEYS.tokensDailyPerUser(today(), 7));
    expect(ttl).toBeGreaterThan(0);
    // 最多一天多一小时（不可能是一个月）
    expect(ttl).toBeLessThanOrEqual(25 * 3600);
  });

  it('0 用量不写（避免无意义地创建键）', async () => {
    const redis = fakeRedis();
    await recordTokens(redis, { promptTokens: 0, completionTokens: 0 }, 7);
    expect(redis.store.size).toBe(0);
  });

  it('不传 userId 时只写全站键（老调用方兼容）', async () => {
    const redis = fakeRedis();
    await recordTokens(redis, { promptTokens: 10, completionTokens: 5 });
    expect(redis.store.get(REDIS_KEYS.tokensDaily(today()))).toBe(15);
    expect(redis.store.size).toBe(1);
  });

  it('只写自己那个用户的键，别的用户不受影响', async () => {
    const redis = fakeRedis({ [REDIS_KEYS.tokensDailyPerUser(today(), 2)]: 100 });
    await recordTokens(redis, { promptTokens: 10, completionTokens: 0 }, 1);
    expect(redis.store.get(REDIS_KEYS.tokensDailyPerUser(today(), 1))).toBe(10);
    expect(redis.store.get(REDIS_KEYS.tokensDailyPerUser(today(), 2))).toBe(100);
  });
});
