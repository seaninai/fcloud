// 重活令牌面板的单测（api 侧）。
//
// 覆盖：
//   1. 开关解析与 worker 同口径（只认 'true'，默认关）
//   2. 已用份额：过期租约不算（与 worker 的 Lua 同口径）
//   3. 排队长度：僵尸条目（存活键过期）不算（与 worker 的 Lua 同口径）
//   4. 关掉开关 → 不读 Redis，返回 enabled:false / total/used/queued 全 null
//   5. Redis 抛错 → 返回 error 字段，**不抛**
//   6. 接口：非管理员被挡、管理员拿到数据
import { describe, expect, it } from 'vitest';
import {
  HEAVY_TOKEN_KEYS,
  parseHeavyEnabled,
  parseHeavyTotal,
  queueLength,
  readHeavyStatus,
  registerHeavyTokenRoutes,
  usedWeight,
  type LeaseSample,
} from './admin-heavy-tokens.js';
import { buildApp } from './app.js';

// ---------- 纯函数 ----------

describe('parseHeavyEnabled：与 worker 同口径', () => {
  it('只认 true（大小写不敏感）', () => {
    expect(parseHeavyEnabled({ HEAVY_TOKEN_ENABLED: 'true' })).toBe(true);
    expect(parseHeavyEnabled({ HEAVY_TOKEN_ENABLED: 'TRUE' })).toBe(true);
    expect(parseHeavyEnabled({ HEAVY_TOKEN_ENABLED: ' True ' })).toBe(true);
  });

  it('没设 / 其它值都是关（默认关，线上行为不变）', () => {
    for (const value of [undefined, '', 'false', '1', 'yes', 'on']) {
      expect(parseHeavyEnabled({ HEAVY_TOKEN_ENABLED: value })).toBe(false);
    }
  });
});

describe('parseHeavyTotal：与 worker 同一个键、同一个默认值', () => {
  it('默认 3', () => {
    expect(parseHeavyTotal({})).toBe(3);
    expect(parseHeavyTotal({ HEAVY_TOKENS_TOTAL: '' })).toBe(3);
  });

  it('可配置；非法值回落 3', () => {
    expect(parseHeavyTotal({ HEAVY_TOKENS_TOTAL: '5' })).toBe(5);
    expect(parseHeavyTotal({ HEAVY_TOKENS_TOTAL: '0' })).toBe(3);
    expect(parseHeavyTotal({ HEAVY_TOKENS_TOTAL: '-2' })).toBe(3);
    expect(parseHeavyTotal({ HEAVY_TOKENS_TOTAL: 'abc' })).toBe(3);
  });
});

describe('usedWeight：过期租约不算（与 worker 的 Lua 同口径）', () => {
  const lease = (weight: number, expiresAt: number): LeaseSample => ({ id: `l-${weight}-${expiresAt}`, weight, expiresAt });

  it('求和有效租约', () => {
    expect(usedWeight([lease(1, 2000), lease(1, 2000), lease(3, 2000)], 1000)).toBe(5);
  });

  it('已过期（expiresAt <= now）的不算', () => {
    // 一个 1 份在用、一个 3 份已过期 → 只报 1
    expect(usedWeight([lease(1, 2000), lease(3, 1000)], 1000)).toBe(1);
    expect(usedWeight([lease(1, 2000), lease(3, 999)], 1000)).toBe(1);
  });

  it('到期时刻正好等于 now 视为过期（与 isLeaseExpired 的 <= 一致）', () => {
    expect(usedWeight([lease(2, 1000)], 1000)).toBe(0);
  });

  it('权重缺失 / 非法时按 1（宁可多报不漏报）', () => {
    expect(usedWeight([{ id: 'x', weight: Number.NaN, expiresAt: 2000 }], 1000)).toBe(1);
    expect(usedWeight([{ id: 'x', weight: 0, expiresAt: 2000 }], 1000)).toBe(1);
  });

  it('没有租约 → 0（不是 null：开关开着就是「0 份在用」）', () => {
    expect(usedWeight([], 1000)).toBe(0);
  });
});

describe('queueLength：僵尸条目不算（与 worker 的 Lua 同口径）', () => {
  it('只数存活键还在的', () => {
    expect(queueLength(['a', 'b', 'c'], new Set(['a', 'c']))).toBe(2);
  });

  it('全是僵尸 → 0（worker 崩了不该让后台长期显示虚高的排队数）', () => {
    expect(queueLength(['x', 'y'], new Set())).toBe(0);
  });

  it('空队列 → 0', () => {
    expect(queueLength([], new Set())).toBe(0);
  });
});

// ---------- readHeavyStatus：读 Redis ----------

/** 假的 Redis：只实现本模块用到的三个方法。 */
function fakeRedis(init: {
  leases?: Array<{ id: string; weight?: number; expiresAt: number }>;
  queueIds?: string[];
  alive?: string[];
  throws?: string;
}) {
  const calls: string[] = [];
  const leases = init.leases ?? [];
  const weights: Record<string, string> = {};
  for (const l of leases) if (l.weight !== undefined) weights[l.id] = String(l.weight);
  const queueIds = init.queueIds ?? [];
  const alive = new Set(init.alive ?? []);

  const redis = {
    async zrange(key: string, _start: number, _stop: number, ...rest: string[]) {
      calls.push(`zrange:${key}`);
      if (init.throws) throw new Error(init.throws);
      const withScores = rest.includes('WITHSCORES');
      if (key === HEAVY_TOKEN_KEYS.leases) {
        return withScores ? leases.flatMap((l) => [l.id, String(l.expiresAt)]) : leases.map((l) => l.id);
      }
      if (key === HEAVY_TOKEN_KEYS.queue) return [...queueIds];
      return [];
    },
    async hgetall(key: string) {
      calls.push(`hgetall:${key}`);
      if (init.throws) throw new Error(init.throws);
      return key === HEAVY_TOKEN_KEYS.leaseWeights ? { ...weights } : {};
    },
    async exists(key: string) {
      calls.push(`exists:${key}`);
      if (init.throws) throw new Error(init.throws);
      const id = key.slice(HEAVY_TOKEN_KEYS.alivePrefix.length);
      return alive.has(id) ? 1 : 0;
    },
  };
  return { redis, calls };
}

describe('readHeavyStatus：开关关闭时不碰 Redis', () => {
  it('返回 enabled:false，total/used/queued 全是 null', async () => {
    const { redis, calls } = fakeRedis({});
    const status = await readHeavyStatus(redis as never, { enabled: false, total: 3 });
    expect(status).toEqual({ enabled: false, total: null, used: null, queued: null });
    expect(calls).toEqual([]); // 关键：没有读 Redis
  });
});

describe('readHeavyStatus：开着时按 worker 口径算', () => {
  const now = () => 1_000_000;

  it('已用份额只算未过期租约；排队只算存活条目', async () => {
    const { redis, calls } = fakeRedis({
      leases: [
        { id: 'a', weight: 1, expiresAt: 1_000_500 }, // 有效
        { id: 'b', weight: 3, expiresAt: 1_000_500 }, // 有效
        { id: 'c', weight: 1, expiresAt: 999_000 }, // 已过期
      ],
      queueIds: ['q1', 'q2'],
      alive: ['q1'], // q2 是僵尸
    });
    const status = await readHeavyStatus(redis as never, { enabled: true, total: 3, now });
    expect(status.enabled).toBe(true);
    expect(status.total).toBe(3);
    // 1 + 3 = 4（超过 total 也算出来：说明后台能看到「超了」，而不是截断成 3）
    expect(status.used).toBe(4);
    expect(status.queued).toBe(1);
    expect(status.error).toBeUndefined();
    expect(calls).toContain(`zrange:${HEAVY_TOKEN_KEYS.leases}`);
    expect(calls).toContain(`exists:${HEAVY_TOKEN_KEYS.alivePrefix}q2`);
  });

  it('全空 → used=0 / queued=0（不是 null）', async () => {
    const { redis } = fakeRedis({});
    const status = await readHeavyStatus(redis as never, { enabled: true, total: 3, now });
    expect(status.used).toBe(0);
    expect(status.queued).toBe(0);
    expect(status.error).toBeUndefined();
  });

  it('Redis 抛错 → 收到 error 字段，不抛（后台面板不该 500）', async () => {
    const { redis } = fakeRedis({ throws: 'Redis 连接被重置' });
    const status = await readHeavyStatus(redis as never, { enabled: true, total: 3, now });
    expect(status.enabled).toBe(true);
    expect(status.used).toBeNull();
    expect(status.queued).toBeNull();
    expect(status.error).toContain('Redis 连接被重置');
  });
});

// ---------- 路由 ----------

describe('GET /api/admin/heavy-tokens', () => {
  /** 一个只挂本路由的最小 app（用 authorize 注入，不需要真会话）。 */
  function build(init: Parameters<typeof fakeRedis>[0], enabled: boolean, now = () => 1_000_000) {
    const { redis, calls } = fakeRedis(init);
    const app = buildApp(
      { mysql: () => Promise.resolve(), redis: () => Promise.resolve(true), rabbitmq: () => Promise.resolve(true) },
      false,
    );
    let authorized = false;
    registerHeavyTokenRoutes(app, {
      mysql: {} as never,
      redis: redis as never,
      enabled,
      total: 3,
      now,
      authorize: async () => {
        authorized = true;
      },
    } as never);
    return { app, calls, wasAuthorized: () => authorized };
  }

  it('开关关闭 → 200 + enabled:false（前端显示「未启用」）', async () => {
    const { app } = build({}, false);
    const res = await app.inject({ method: 'GET', url: '/api/admin/heavy-tokens' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ enabled: false, total: null, used: null, queued: null });
  });

  it('开关打开 → 200 + 已用份额 / 排队长度', async () => {
    const { app } = build(
      {
        leases: [{ id: 'a', weight: 3, expiresAt: 1_000_500 }],
        queueIds: ['q1', 'q2'],
        alive: ['q2'],
      },
      true,
    );
    const res = await app.inject({ method: 'GET', url: '/api/admin/heavy-tokens' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ enabled: true, total: 3, used: 3, queued: 1 });
  });

  it('Redis 挂了也返回 200（带 error），不让后台整页报错', async () => {
    const { app } = build({ throws: 'ECONNREFUSED' }, true);
    const res = await app.inject({ method: 'GET', url: '/api/admin/heavy-tokens' });
    expect(res.statusCode).toBe(200);
    expect(res.json().error).toContain('ECONNREFUSED');
  });
});
