// 3.15.9 模型熔断器（circuit breaker）：额度耗尽 / key 失效时，暂停全站新任务，而不是让每个任务各自失败。
//
// 状态存在 Redis 里（多个 worker 副本共享一份），三个状态：
//
//   CLOSED（正常）──致命错误──▶ OPEN（断开：冷却期内所有新任务原样放回队列，不建沙箱、不调模型）
//      ▲                            │ 冷却期到（key 过期）
//      │ 探测任务的模型请求成功       ▼
//      └──────────────────── HALF-OPEN（半开：只放行 **一个** 探测任务，其他继续等）
//                                   │ 探测又遇到致命错误
//                                   └──▶ 回到 OPEN，冷却期翻倍（1 → 2 → 4 … 封顶 15 分钟）
//
// 充值 / 换好 key 之后不用人工操作：下一次半开探测成功，熔断自动闭合，排队的任务接着跑。
//
// Redis 不可用时一律放行（fail-open）：熔断器是保护措施，不能因为它自己出故障把正常业务停掉。
import type { LlmFatalReason } from './errors.js';

/** ioredis 的最小子集（测试可以给内存实现）。 */
export interface BreakerRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: Array<string | number>): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  incr(key: string): Promise<number>;
  pttl(key: string): Promise<number>;
}

export interface BreakerTrip {
  reason: LlmFatalReason;
  detail: string;
  at: number;
}

export type BreakerDecision =
  | { allow: true; probe: boolean }
  | { allow: false; reason: LlmFatalReason; retryInMs: number };

export interface BreakerStatus {
  state: 'open' | 'half-open';
  trip: BreakerTrip;
  /** 本轮冷却还剩多久（half-open 时为 0）。 */
  openForMs: number;
  /** 1 小时内连续熔断的次数。 */
  trips: number;
}

export interface LlmBreaker {
  /** 任务开始前问一次：放行（可能是半开探测）还是继续排队。 */
  check(): Promise<BreakerDecision>;
  /** 遇到致命错误：断开（或从半开回到断开），冷却期按连续次数翻倍。 */
  trip(reason: LlmFatalReason, detail: string): Promise<void>;
  /** 模型请求成功：如果之前熔断过，闭合并清掉状态。 */
  recordSuccess(): Promise<void>;
  /**
   * 探测任务结束（不论成败）时调用：交还探测租约。
   * 探测任务如果因为别的原因（不是模型）失败了，不交还的话其他任务要白等满 15 分钟租约。
   */
  endProbe(): Promise<void>;
  /** 告警 / 管理页用：当前是否熔断；正常时返回 null。 */
  status(): Promise<BreakerStatus | null>;
}

export interface BreakerOptions {
  prefix?: string;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  /** 半开探测任务的租约：探测者崩了，过期后别的 worker 能接着探测。 */
  probeLeaseMs?: number;
  log?: (line: string) => void;
  now?: () => number;
}

export const BREAKER_DEFAULTS = {
  prefix: 'fcloud:llm:breaker:',
  baseCooldownMs: 60_000,
  maxCooldownMs: 15 * 60_000,
  probeLeaseMs: 15 * 60_000,
} as const;

/** 第 n 次连续熔断的冷却期：1 分钟起步翻倍，封顶 15 分钟。导出给测试。 */
export function breakerCooldownMs(trips: number, base: number, max: number): number {
  return Math.min(max, base * 2 ** Math.max(0, trips - 1));
}

export function createLlmBreaker(redis: BreakerRedis | null | undefined, options: BreakerOptions = {}): LlmBreaker {
  const p = options.prefix ?? BREAKER_DEFAULTS.prefix;
  const keys = { open: `${p}open`, tripped: `${p}tripped`, probe: `${p}probe`, trips: `${p}trips` };
  const base = options.baseCooldownMs ?? BREAKER_DEFAULTS.baseCooldownMs;
  const max = options.maxCooldownMs ?? BREAKER_DEFAULTS.maxCooldownMs;
  const probeLeaseMs = options.probeLeaseMs ?? BREAKER_DEFAULTS.probeLeaseMs;
  const log = options.log ?? (() => undefined);
  const now = options.now ?? Date.now;
  /**
   * 本进程是否见过熔断状态。recordSuccess 每次模型请求成功都会调用，
   * 平时（从没熔断过）它什么都不做，不给 Redis 多加一次往返。
   */
  let maybeTripped = false;

  const parse = (raw: string | null): BreakerTrip | null => {
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as Partial<BreakerTrip>;
      if ((v.reason === 'quota' || v.reason === 'auth') && typeof v.at === 'number') {
        return { reason: v.reason, detail: String(v.detail ?? ''), at: v.at };
      }
    } catch {
      /* 坏数据当没有 */
    }
    return null;
  };

  if (!redis) {
    return {
      check: async () => ({ allow: true, probe: false }),
      trip: async () => undefined,
      recordSuccess: async () => undefined,
      endProbe: async () => undefined,
      status: async () => null,
    };
  }

  return {
    async check() {
      try {
        const open = parse(await redis.get(keys.open));
        if (open) {
          maybeTripped = true;
          const ttl = await redis.pttl(keys.open);
          return { allow: false, reason: open.reason, retryInMs: ttl > 0 ? ttl : base };
        }
        const tripped = parse(await redis.get(keys.tripped));
        if (!tripped) return { allow: true, probe: false };
        maybeTripped = true;
        // 半开：抢探测租约，只有一个任务能拿到
        const got = await redis.set(keys.probe, String(now()), 'PX', probeLeaseMs, 'NX');
        if (got === 'OK') {
          log(`llm_breaker half-open: 放行一个探测任务（原因 ${tripped.reason}）`);
          return { allow: true, probe: true };
        }
        return { allow: false, reason: tripped.reason, retryInMs: 30_000 };
      } catch {
        return { allow: true, probe: false };
      }
    },

    async trip(reason, detail) {
      maybeTripped = true;
      try {
        // 连续熔断计数：1 小时窗口（第一次熔断时开窗）
        await redis.set(keys.trips, '0', 'EX', 3600, 'NX');
        const trips = await redis.incr(keys.trips);
        const cooldown = breakerCooldownMs(trips, base, max);
        const value = JSON.stringify({ reason, detail: detail.slice(0, 300), at: now() } satisfies BreakerTrip);
        await redis.set(keys.open, value, 'PX', cooldown);
        await redis.set(keys.tripped, value, 'EX', 24 * 3600);
        await redis.del(keys.probe);
        log(`llm_breaker OPEN reason=${reason} trips=${trips} cooldown_ms=${cooldown}`);
      } catch (e) {
        log(`llm_breaker 写入失败（不影响任务）：${(e as Error).message}`);
      }
    },

    async recordSuccess() {
      if (!maybeTripped) return;
      try {
        const n = await redis.del(keys.open, keys.tripped, keys.probe, keys.trips);
        maybeTripped = false;
        if (n > 0) log('llm_breaker CLOSED：探测请求成功，恢复正常');
      } catch {
        /* 下次成功再试 */
      }
    },

    async endProbe() {
      try {
        await redis.del(keys.probe);
      } catch {
        /* 租约到期会自己释放 */
      }
    },

    async status() {
      try {
        const open = parse(await redis.get(keys.open));
        const tripped = open ?? parse(await redis.get(keys.tripped));
        if (!tripped) return null;
        const ttl = open ? await redis.pttl(keys.open) : 0;
        const trips = Number(await redis.get(keys.trips)) || 1;
        return { state: open ? 'open' : 'half-open', trip: tripped, openForMs: Math.max(0, ttl), trips };
      } catch {
        return null;
      }
    },
  };
}
