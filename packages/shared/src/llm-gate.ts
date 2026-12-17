// 模型调用排队（LLM 并发闸，3.5.0）。
//
// 为什么要有：模型套餐限制「同时在途的请求」最多 10 个（超出返回 HTTP 400
// `tier_limit_exceeded: Plan concurrency limit exceeded (10)`）。3.4.0 的 14 / 20 并发压测里，
// 超出的任务在第一次调用模型时就被拒，重试两次后整个任务判失败。
//
// 怎么做：一个 Redis 上的全局名额池（ZSET，member = 请求 id，score = 租约到期时间），
// api（对话）和 worker（任务）共用同一份状态：
//   - 名额只在「调用模型的那几秒」占用：调用前拿、返回后还（执行工具时不占）；
//   - 两条泳道：interactive（对话、起标题）能用全部名额，task（任务）最多用 total - reserved，
//     预留的名额只给对话 → 任务再多，用户发消息也不用排队；
//   - 租约 + 心跳：进程崩了名额到期自动回收，不会永久泄漏；
//   - **永不卡死**：Redis 出错、或等待超过上限 → 降级直接调用（最坏等于没有闸门）；
//   - 套餐仍然拒绝（比如同一套餐还被别的程序占着）→ 把这次当「名额不够」：还名额、退避、再排队，
//     不再让整个任务失败。
//
// 只依赖一个最小的 Redis 接口（eval），api 和 worker 直接传 ioredis 实例即可。

/** 只用到 eval；ioredis 实例天然满足。 */
export interface LlmGateRedis {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

/** interactive = 用户在等的（对话、起标题）；task = 后台任务。 */
export type LlmGateLane = 'interactive' | 'task';

export interface LlmGateOptions {
  /** 总名额（= 套餐的并发上限）。<= 0 表示关闭闸门。 */
  total: number;
  /** 只给 interactive 用的名额数。task 最多用 total - reserved（至少 1）。 */
  reservedInteractive: number;
  /**
   * 3.9.0：调用结束后名额再保留多久才算空出来（毫秒）。默认 0 = 立刻归还。
   * 实测网关在请求结束后还会把名额占约 2 秒：立刻归还会让下一个请求撞上 tier_limit_exceeded。
   */
  releaseHoldMs?: number;
  /** 租约时长；长回复靠心跳续租。默认 120s。 */
  leaseMs?: number;
  /** 心跳间隔。默认 30s。 */
  heartbeatMs?: number;
  /** 排队轮询间隔（会加 ±30% 抖动，避免多个等待者同一时刻撞上）。默认 200ms。 */
  pollMs?: number;
  /** 等多久还拿不到就降级直接调用。默认 task 10 分钟、interactive 5 分钟（3.5.1 前是 30 秒，到点直接撞限额报错）。 */
  maxWaitMs?: Partial<Record<LlmGateLane, number>>;
  /** 排队超过这么久才通知调用方（前端显示「等待模型空闲…」）。默认 2s。 */
  notifyAfterMs?: number;
  /** 套餐仍拒绝时的退避：base * 2^n，封顶 max。默认 2s / 15s。 */
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** Redis 键。默认 `llm:inflight`。 */
  key?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  makeId?: () => string;
  log?: (line: string) => void;
}

export interface LlmGateRunOptions {
  signal?: AbortSignal;
  /** 排队超过 notifyAfterMs 时调用一次（参数 = 已等待毫秒）。 */
  onQueueWait?: (waitedMs: number) => void;
  /** 观测：每次调用结束回调（排队耗时 / 调用耗时 / 是否降级 / 因套餐拒绝重排了几次）。 */
  onMeasured?: (m: LlmCallMeasure) => void;
  /** 观测用的标签（任务 id / 会话 id），只进日志行。 */
  tag?: string;
}

export interface LlmCallMeasure {
  lane: LlmGateLane;
  waitMs: number;
  callMs: number;
  degraded: boolean;
  limitRetries: number;
}

export interface LlmGate {
  readonly enabled: boolean;
  /** 拿名额 → fn() → 还名额。fn 的返回值 / 异常原样透传（套餐并发拒绝除外：会退避后重排）。 */
  run<T>(lane: LlmGateLane, fn: () => Promise<T>, opts?: LlmGateRunOptions): Promise<T>;
  /** 当前在途数（读不到返回 null）。 */
  inflight(): Promise<number | null>;
}

/**
 * 是不是「套餐并发超限」：HTTP 429，或 400 且响应体带 tier_limit_exceeded / concurrency limit。
 * 只认这几种，避免把真正的 400（参数错误）当成可重试。
 */
export function isLlmConcurrencyLimit(status: number | undefined, body: string | undefined): boolean {
  // 额度 / 余额耗尽也可能是 429（OpenAI 的 insufficient_quota）：那不是「挤」，排队重试多久都没用，
  // 必须交给熔断器（worker/src/llm/breaker.ts），不能在这里退避等到 maxWait。
  if (isLlmQuotaExhausted(status, body)) return false;
  if (status === 429) return true;
  if (status !== 400) return false;
  const b = (body ?? '').toLowerCase();
  return b.includes('tier_limit_exceeded') || b.includes('concurrency limit');
}

/** 3.16 思考强度：OpenAI 兼容的 reasoning_effort。null = 不传，用模型默认。 */
export type ReasoningEffort = 'low' | 'medium' | 'high';

/**
 * 解析思考强度配置：low / medium / high；off / none / default / 空 → null（不传这个参数）。
 * 其他值抛错：拼错时不能悄悄换成别的强度。
 */
export function parseReasoningEffort(value: string | undefined, fallback: ReasoningEffort | null): ReasoningEffort | null {
  if (value === undefined) return fallback;
  const v = value.trim().toLowerCase();
  if (v === 'low' || v === 'medium' || v === 'high') return v;
  if (v === '' || v === 'off' || v === 'none' || v === 'default') return null;
  throw new Error(`思考强度只能是 low / medium / high / off（当前 ${value}）`);
}

/**
 * 是不是「账户额度 / 余额耗尽」：重试无用、需要人去充值的那一类。
 * 各家网关的说法不一样，这里只认明确的关键字；HTTP 402（Payment Required）一律算。
 */
export function isLlmQuotaExhausted(status: number | undefined, body: string | undefined): boolean {
  if (status === 402) return true;
  if (status !== 429 && status !== 400 && status !== 403) return false;
  const b = (body ?? '').toLowerCase();
  return /insufficient_quota|insufficient[ _]balance|quota[ _]exceeded|exceeded your current quota|billing|credit balance|out of credits|余额不足|额度不足|额度已用完|欠费/.test(b);
}

/** 从各种错误对象里认出「套餐并发超限」（worker 的 LLMHttpError / api 的 ChatLlmError 都适用）。 */
export function errorIsLlmConcurrencyLimit(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { status?: unknown; message?: unknown; raw?: unknown };
  const status = typeof e.status === 'number' ? e.status : undefined;
  const text = `${typeof e.message === 'string' ? e.message : ''} ${typeof e.raw === 'string' ? e.raw : ''}`;
  if (status !== undefined) return isLlmConcurrencyLimit(status, text);
  // 没有 status 字段（ChatLlmError）：从消息里认「返回 400/429」+ 关键字
  const lower = text.toLowerCase();
  if (/\b429\b/.test(lower)) return true;
  return /\b400\b/.test(lower) && (lower.includes('tier_limit_exceeded') || lower.includes('concurrency limit'));
}

/** task 泳道可用的名额（至少 1，避免配置错误让任务永远排不上）。 */
export function laneLimit(lane: LlmGateLane, total: number, reservedInteractive: number): number {
  if (lane === 'interactive') return total;
  return Math.max(1, total - Math.max(0, reservedInteractive));
}

// 原子地：清过期 → 数在途 → 没满就占位。KEYS[1]=zset；ARGV: now, expireAt, limit, id
const ACQUIRE_LUA = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
local n = redis.call('ZCARD', KEYS[1])
if n < tonumber(ARGV[3]) then
  redis.call('ZADD', KEYS[1], ARGV[2], ARGV[4])
  redis.call('PEXPIRE', KEYS[1], 600000)
  return 1
end
return 0
`;
const RELEASE_LUA = `return redis.call('ZREM', KEYS[1], ARGV[1])`;
// 3.9.0：延迟归还 = 把租约改成 holdMs 后过期（XX：已被回收的不复活）；ACQUIRE 时按分数清掉
const RELEASE_HOLD_LUA = `return redis.call('ZADD', KEYS[1], 'XX', ARGV[2], ARGV[1])`;
// 只续还在的（XX）：已被当成过期回收的不复活
const HEARTBEAT_LUA = `
redis.call('PEXPIRE', KEYS[1], 600000)
return redis.call('ZADD', KEYS[1], 'XX', 'CH', ARGV[2], ARGV[1])
`;
const INFLIGHT_LUA = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
return redis.call('ZCARD', KEYS[1])
`;

let seq = 0;
const defaultMakeId = (): string => {
  seq += 1;
  return `${process.pid}-${Date.now().toString(36)}-${seq}-${Math.random().toString(36).slice(2, 8)}`;
};

function abortError(): Error {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

/** 关闭状态的闸门：直接调用（测试 / 本地 / 未配置时用）。 */
export function createNoopLlmGate(): LlmGate {
  return {
    enabled: false,
    async run(lane, fn, opts) {
      const started = Date.now();
      try {
        return await fn();
      } finally {
        opts?.onMeasured?.({ lane, waitMs: 0, callMs: Date.now() - started, degraded: false, limitRetries: 0 });
      }
    },
    async inflight() {
      return null;
    },
  };
}

export function createLlmGate(redis: LlmGateRedis | null | undefined, options: LlmGateOptions): LlmGate {
  if (!redis || !(options.total > 0)) return createNoopLlmGate();
  const key = options.key ?? 'llm:inflight';
  const leaseMs = options.leaseMs ?? 120_000;
  const releaseHoldMs = Math.max(0, options.releaseHoldMs ?? 0);
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const pollMs = options.pollMs ?? 200;
  const notifyAfterMs = options.notifyAfterMs ?? 2_000;
  const retryBaseMs = options.retryBaseMs ?? 2_000;
  const retryMaxMs = options.retryMaxMs ?? 15_000;
  const maxWait: Record<LlmGateLane, number> = {
    task: options.maxWaitMs?.task ?? 10 * 60_000,
    interactive: options.maxWaitMs?.interactive ?? 5 * 60_000,
  };
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const makeId = options.makeId ?? defaultMakeId;
  const log = options.log ?? (() => {});
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(1, ms))));

  /** 占一个名额；返回 true = 占到。Redis 出错按「占不到」处理并由调用方决定降级。 */
  const tryAcquire = async (id: string, lane: LlmGateLane): Promise<boolean | 'error'> => {
    try {
      const t = now();
      const r = await redis.eval(ACQUIRE_LUA, 1, key, t, t + leaseMs, laneLimit(lane, options.total, options.reservedInteractive), id);
      return Number(r) === 1;
    } catch (e) {
      log(`llm_gate redis error (acquire): ${(e as Error).message}`);
      return 'error';
    }
  };
  const release = async (id: string): Promise<void> => {
    try {
      if (releaseHoldMs > 0) await redis.eval(RELEASE_HOLD_LUA, 1, key, id, now() + releaseHoldMs);
      else await redis.eval(RELEASE_LUA, 1, key, id);
    } catch (e) {
      log(`llm_gate redis error (release): ${(e as Error).message}`);
    }
  };

  /** 排队直到拿到名额；返回 { acquired, waitMs }。超时 / Redis 出错 → acquired=false（降级）。 */
  const acquire = async (
    lane: LlmGateLane,
    id: string,
    startedAt: number,
    opts: LlmGateRunOptions | undefined,
    notified: { done: boolean },
  ): Promise<boolean> => {
    for (;;) {
      if (opts?.signal?.aborted) throw abortError();
      const r = await tryAcquire(id, lane);
      if (r === true) return true;
      if (r === 'error') return false;
      const waited = now() - startedAt;
      if (!notified.done && waited >= notifyAfterMs) {
        notified.done = true;
        try {
          opts?.onQueueWait?.(waited);
        } catch {
          /* 通知失败不影响调用 */
        }
      }
      if (waited >= maxWait[lane]) return false;
      await sleep(pollMs * (0.7 + random() * 0.6));
    }
  };

  return {
    enabled: true,
    async run(lane, fn, opts) {
      const startedAt = now();
      const notified = { done: false };
      let waitMs = 0;
      let limitRetries = 0;
      let degraded = false;
      for (;;) {
        const id = makeId();
        const waitStart = now();
        const acquired = await acquire(lane, id, startedAt, opts, notified);
        waitMs += now() - waitStart;
        if (!acquired) degraded = true;
        // 心跳：回复很长（思考模型）时续租，避免被当成过期回收
        let timer: ReturnType<typeof setInterval> | null = null;
        if (acquired) {
          timer = setInterval(() => {
            void redis.eval(HEARTBEAT_LUA, 1, key, id, now() + leaseMs).catch(() => undefined);
          }, heartbeatMs);
          (timer as { unref?: () => void }).unref?.();
        }
        const callStart = now();
        try {
          const result = await fn();
          const m = { lane, waitMs, callMs: now() - callStart, degraded, limitRetries };
          log(`llm_call lane=${lane}${opts?.tag ? ` tag=${opts.tag}` : ''} wait_ms=${m.waitMs} call_ms=${m.callMs} degraded=${degraded} limit_retries=${limitRetries}`);
          opts?.onMeasured?.(m);
          return result;
        } catch (error) {
          // 套餐仍然拒绝：还名额、退避、重新排队（总等待仍受 maxWait 约束，超了就把错误抛出去）
          if (errorIsLlmConcurrencyLimit(error) && !opts?.signal?.aborted && now() - startedAt < maxWait[lane]) {
            limitRetries += 1;
            const backoff = Math.min(retryMaxMs, retryBaseMs * 2 ** (limitRetries - 1)) * (0.8 + random() * 0.4);
            log(`llm_limit lane=${lane}${opts?.tag ? ` tag=${opts.tag}` : ''} retry=${limitRetries} backoff_ms=${Math.round(backoff)}`);
            if (!notified.done) {
              notified.done = true;
              try {
                opts?.onQueueWait?.(now() - startedAt);
              } catch {
                /* ignore */
              }
            }
            if (timer) clearInterval(timer);
            timer = null;
            if (acquired) await release(id);
            await sleep(backoff);
            waitMs += backoff;
            continue;
          }
          throw error;
        } finally {
          if (timer) clearInterval(timer);
          if (acquired) await release(id);
        }
      }
    },
    async inflight() {
      try {
        return Number(await redis.eval(INFLIGHT_LUA, 1, key, now()));
      } catch {
        return null;
      }
    },
  };
}
