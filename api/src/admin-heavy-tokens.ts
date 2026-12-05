// 管理后台的「重活令牌」面板（issue #115 / PR #124 的重活令牌可视化）。
//
// 读 Redis 里 worker 写的三个结构，换算成给人看的两个数字：
//   已用份额 —— `heavy:leases`（ZSET：member = holderId，score = 租约到期毫秒）
//                + `heavy:leases:w`（HASH：holderId → weight）
//   排队长度 —— `heavy:queue`（ZSET：member = 请求 id，score = 入队序号）
//                + `heavy:queue:w`（HASH：请求 id → weight）
//                + `heavy:alive:<id>`（每个排队者的存活键，带 PX）
//
// **统计口径必须和 worker 的判断一致，否则后台会显示一个 worker 并不认的数字**：
//   - 已用份额：只算 `score > now` 的租约（过期租约在 worker 的 Lua 里会被先剔掉）；
//   - 排队长度：只算存活键还在的条目（worker 的 Lua 会把「存活键已不在」的队首当僵尸清掉）。
//
// 开关：与 worker **同一个** ConfigMap（`k8s/20-app-config.yaml` 的 `fcloud-config`，两边都 envFrom），
// 读同一个环境变量 `HEAVY_TOKEN_ENABLED`。没设 / 不是 `true` → `enabled: false`，
// 后台显示「未启用」（这时 Redis 里那几个键本来也不该有数据）。
//
// 为什么不让 api 靠「Redis 里有没有键」判断开关：空 ZSET 会被 Redis 自动删除，
// 「开关关着」和「开着但此刻没有重活」在 Redis 里长得一样，会把没启用显示成「0 份在用」。
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'mysql2/promise';
import { createAuthHooks } from './auth.js';

/** 与 worker 的 HEAVY_TOKEN_KEYS 保持一致（跨进程共享的键名，改一处要改两处）。 */
export const HEAVY_TOKEN_KEYS = {
  leases: 'heavy:leases',
  leaseWeights: 'heavy:leases:w',
  queue: 'heavy:queue',
  queueWeights: 'heavy:queue:w',
  queueSeq: 'heavy:queue:seq',
  alivePrefix: 'heavy:alive:',
} as const;

/** `/api/admin/heavy-tokens` 的响应。 */
export interface HeavyTokenStatus {
  /** 开关是否打开（api 与 worker 读同一个 HEAVY_TOKEN_ENABLED）。 */
  enabled: boolean;
  /** 总份额；未启用时为 null（此时没有意义）。 */
  total: number | null;
  /** 当前已占用的份额（只算未过期的租约）；未启用时为 null。 */
  used: number | null;
  /** 当前排队等令牌的请求数（只算存活键还在的）；未启用时为 null。 */
  queued: number | null;
  /** 读取 Redis 失败时给前端的提示（**不抛 500**：后台面板挂了不该整页报错）。 */
  error?: string;
}

/** 从环境变量解析总份额（与 worker 的 HEAVY_TOKENS_TOTAL 同一个键、同一个默认值）。 */
export function parseHeavyTotal(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = (env.HEAVY_TOKENS_TOTAL ?? '').trim();
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3;
}

/** 开关：与 worker 同口径，只认 'true'（大小写不敏感）。 */
export function parseHeavyEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return (env.HEAVY_TOKEN_ENABLED ?? '').trim().toLowerCase() === 'true';
}

/** 一条租约（ZSET member + 权重 + 到期时间）。 */
export interface LeaseSample {
  id: string;
  weight: number;
  expiresAt: number;
}

/**
 * 已用份额（**纯函数**）：只算按时到期的租约。
 *
 * worker 的 Lua 里 `ZREMRANGEBYSCORE leases -inf now` 先清过期再求和，这里同口径。
 * 权重读不到的租约（HASH 里没这项）按 1 算 —— 与 worker 的「队首读不到权重按 1」一致，
 * 宁可多报一份也不漏报一份，避免后台显示「只用了 1 份」而 worker 其实还占着 3 份。
 */
export function usedWeight(leases: LeaseSample[], nowMs: number): number {
  let sum = 0;
  for (const lease of leases) {
    if (!Number.isFinite(lease.expiresAt) || lease.expiresAt <= nowMs) continue;
    const w = Number(lease.weight);
    sum += Number.isFinite(w) && w >= 1 ? Math.floor(w) : 1;
  }
  return sum;
}

/**
 * 排队长度（**纯函数**）：只算存活键还在的条目。
 *
 * worker 的 Lua 在准入前会清掉「存活键不存在」的队首（僵尸），所以后台也不该把它们算进去；
 * 否则 worker 崩溃后后台会长期显示一个虚高的排队数。
 *
 * `aliveIds` 是当前存在的 `heavy:alive:<id>` 集合（调用方批量查 EXISTS 得到）。
 */
export function queueLength(queueIds: string[], aliveIds: Set<string>): number {
  return queueIds.filter((id) => aliveIds.has(id)).length;
}

interface HeavyTokenRoutesOptions {
  redis: Redis;
  /** 鉴权只用到 redis；createAuthHooks 的类型要求两个都给（与 admin-system 一致）。 */
  mysql: Pool;
  /** 开关（由 server 从配置传入；测试里直接给 true / false）。 */
  enabled: boolean;
  /** 总份额（默认 3）。 */
  total?: number;
  /** 时钟（测试用）。 */
  now?: () => number;
  /** 测试注入用：替换 requireAdmin（生产不传，走真会话 + role 校验）。 */
  authorize?: (request: unknown) => Promise<void>;
}

/**
 * 把 Redis 里的原始结构读成面板要的数字。**任何失败都收成 error 字段，不抛**：
 * 这个接口是运维观测用的，Redis 抖一下不该让后台页面 500。
 */
export async function readHeavyStatus(
  redis: Pick<Redis, 'zrange' | 'hgetall' | 'exists'>,
  opts: { enabled: boolean; total: number; now?: () => number },
): Promise<HeavyTokenStatus> {
  if (!opts.enabled) {
    return { enabled: false, total: null, used: null, queued: null };
  }
  const now = opts.now ?? (() => Date.now());
  try {
    // 租约：ZRANGE WITHSCORES 拿到 [member, score, member, score, ...]
    const leaseRaw = (await redis.zrange(HEAVY_TOKEN_KEYS.leases, 0, -1, 'WITHSCORES')) as string[];
    const leaseWeights = await redis.hgetall(HEAVY_TOKEN_KEYS.leaseWeights);
    const leases: LeaseSample[] = [];
    for (let i = 0; i + 1 < leaseRaw.length; i += 2) {
      leases.push({
        id: leaseRaw[i]!,
        weight: Number(leaseWeights[leaseRaw[i]!] ?? 1),
        expiresAt: Number(leaseRaw[i + 1]),
      });
    }

    // 队列：ZSET member = 请求 id；存活键逐个 EXISTS（排队长度一般是个个位数，批量查很便宜）
    const queueIds = (await redis.zrange(HEAVY_TOKEN_KEYS.queue, 0, -1)) as string[];
    const alive = new Set<string>();
    for (const id of queueIds) {
      if ((await redis.exists(`${HEAVY_TOKEN_KEYS.alivePrefix}${id}`)) === 1) alive.add(id);
    }

    return {
      enabled: true,
      total: opts.total,
      used: usedWeight(leases, now()),
      queued: queueLength(queueIds, alive),
    };
  } catch (e) {
    return {
      enabled: true,
      total: opts.total,
      used: null,
      queued: null,
      error: (e as Error).message,
    };
  }
}

export function registerHeavyTokenRoutes(app: FastifyInstance, options: HeavyTokenRoutesOptions): void {
  const { redis } = options;
  const requireAdmin = options.authorize ?? createAuthHooks(options).requireAdmin;
  const total = options.total ?? 3;

  app.get('/api/admin/heavy-tokens', { preHandler: requireAdmin }, async () => {
    return readHeavyStatus(redis, { enabled: options.enabled, total, now: options.now });
  });
}
