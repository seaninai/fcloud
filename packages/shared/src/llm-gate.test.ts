import { describe, expect, it } from 'vitest';
import {
  createLlmGate,
  errorIsLlmConcurrencyLimit,
  isLlmConcurrencyLimit,
  laneLimit,
  type LlmGateRedis,
} from './llm-gate.js';

/** 内存版 Redis：只实现 llm-gate 用到的四段 Lua 的语义。 */
function fakeRedis(opts: { failEval?: boolean } = {}) {
  const z = new Map<string, number>();
  let maxSeen = 0;
  const redis: LlmGateRedis & { size(): number; maxSeen(): number } = {
    async eval(script: string, _n: number, ...args: Array<string | number>) {
      if (opts.failEval) throw new Error('redis down');
      const purge = (t: number) => {
        for (const [k, v] of z) if (v <= t) z.delete(k);
      };
      if (script.includes('ZCARD') && script.includes("'ZADD'") && script.includes('if n <')) {
        const [, now, expireAt, limit, id] = args as [string, number, number, number, string];
        purge(Number(now));
        if (z.size < Number(limit)) {
          z.set(String(id), Number(expireAt));
          maxSeen = Math.max(maxSeen, z.size);
          return 1;
        }
        return 0;
      }
      if (script.includes("'XX'")) {
        const [, id, expireAt] = args;
        if (!z.has(String(id))) return 0;
        z.set(String(id), Number(expireAt));
        return 1;
      }
      if (script.includes("'ZREM'")) {
        return z.delete(String(args[1])) ? 1 : 0;
      }
      purge(Number(args[1]));
      return z.size;
    },
    size: () => z.size,
    maxSeen: () => maxSeen,
  };
  return redis;
}

const deferred = () => {
  let resolve!: () => void;
  const p = new Promise<void>((r) => { resolve = r; });
  return { p, resolve };
};
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe('isLlmConcurrencyLimit / errorIsLlmConcurrencyLimit', () => {
  it('认 429 和 400 + tier_limit_exceeded，不认普通 400', () => {
    expect(isLlmConcurrencyLimit(429, '')).toBe(true);
    expect(isLlmConcurrencyLimit(400, '{"error":{"code":"tier_limit_exceeded"}}')).toBe(true);
    expect(isLlmConcurrencyLimit(400, 'Plan concurrency limit exceeded (10)')).toBe(true);
    expect(isLlmConcurrencyLimit(400, 'invalid messages')).toBe(false);
    expect(isLlmConcurrencyLimit(500, 'tier_limit_exceeded')).toBe(false);
  });
  it('worker 的错误（有 status）和 api 的错误（只有 message / raw）都能认', () => {
    expect(errorIsLlmConcurrencyLimit({ status: 400, message: 'LLM 请求失败 HTTP 400: {"error":{"code":"tier_limit_exceeded"}}' })).toBe(true);
    expect(errorIsLlmConcurrencyLimit({ status: 400, message: 'LLM 请求失败 HTTP 400: bad request' })).toBe(false);
    expect(errorIsLlmConcurrencyLimit({ message: '大模型返回 400', raw: '{"error":{"code":"tier_limit_exceeded"}}' })).toBe(true);
    expect(errorIsLlmConcurrencyLimit({ message: '大模型返回 429' })).toBe(true);
    expect(errorIsLlmConcurrencyLimit(new Error('boom'))).toBe(false);
  });
});

describe('laneLimit', () => {
  it('task 少用预留的名额，至少 1', () => {
    expect(laneLimit('interactive', 10, 1)).toBe(10);
    expect(laneLimit('task', 10, 1)).toBe(9);
    expect(laneLimit('task', 1, 5)).toBe(1);
  });
});

describe('createLlmGate', () => {
  it('total <= 0 或没有 Redis → 关闭，直接调用', async () => {
    expect(createLlmGate(fakeRedis(), { total: 0, reservedInteractive: 1 }).enabled).toBe(false);
    const g = createLlmGate(null, { total: 10, reservedInteractive: 1 });
    expect(g.enabled).toBe(false);
    expect(await g.run('task', async () => 42)).toBe(42);
  });

  it('task 泳道最多同时 total - reserved 个；对话能用预留的名额，不用排队', async () => {
    const redis = fakeRedis();
    const gate = createLlmGate(redis, { total: 3, reservedInteractive: 1, pollMs: 5 });
    const holds = [deferred(), deferred(), deferred()];
    const started: number[] = [];
    const runs = holds.map((h, i) => gate.run('task', async () => { started.push(i); await h.p; return i; }));
    await tick();
    expect(started).toEqual([0, 1]); // 第 3 个任务在排队
    // 对话来了：用预留名额，立刻开始
    let chatStarted = false;
    const chat = gate.run('interactive', async () => { chatStarted = true; return 'hi'; });
    await tick();
    expect(chatStarted).toBe(true);
    expect(await chat).toBe('hi');
    // 前面一个任务调用结束 → 排队的那个拿到名额
    holds[0]!.resolve();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    holds[1]!.resolve();
    holds[2]!.resolve();
    expect(await Promise.all(runs)).toEqual([0, 1, 2]);
    expect(redis.size()).toBe(0); // 名额全部还回
    expect(redis.maxSeen()).toBeLessThanOrEqual(3);
  });

  it('排队超过 notifyAfterMs 通知一次（前端显示「等待模型空闲…」）', async () => {
    const gate = createLlmGate(fakeRedis(), { total: 1, reservedInteractive: 0, pollMs: 5, notifyAfterMs: 20 });
    const h = deferred();
    const first = gate.run('task', () => h.p);
    const waits: number[] = [];
    const second = gate.run('task', async () => 'ok', { onQueueWait: (ms) => waits.push(ms) });
    await tick(80);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(20);
    h.resolve();
    await first;
    expect(await second).toBe('ok');
  });

  it('套餐仍拒绝（tier_limit_exceeded）→ 退避后重试，不让调用失败', async () => {
    const lines: string[] = [];
    const gate = createLlmGate(fakeRedis(), { total: 2, reservedInteractive: 0, pollMs: 5, retryBaseMs: 5, retryMaxMs: 10, log: (l) => lines.push(l) });
    let calls = 0;
    const measured: number[] = [];
    const out = await gate.run('task', async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('LLM 请求失败 HTTP 400: {"error":{"code":"tier_limit_exceeded"}}'), { status: 400 });
      return 'done';
    }, { onMeasured: (m) => measured.push(m.limitRetries) });
    expect(out).toBe('done');
    expect(calls).toBe(3);
    expect(measured).toEqual([2]);
    expect(lines.filter((l) => l.startsWith('llm_limit'))).toHaveLength(2);
  });

  it('其他错误原样抛出，名额照样归还', async () => {
    const redis = fakeRedis();
    const gate = createLlmGate(redis, { total: 2, reservedInteractive: 0 });
    await expect(gate.run('task', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(redis.size()).toBe(0);
  });

  it('Redis 挂了 → 降级直接调用（不卡任务）', async () => {
    const measured: boolean[] = [];
    const gate = createLlmGate(fakeRedis({ failEval: true }), { total: 2, reservedInteractive: 0 });
    expect(await gate.run('task', async () => 'ok', { onMeasured: (m) => measured.push(m.degraded) })).toBe('ok');
    expect(measured).toEqual([true]);
  });

  it('等太久 → 降级直接调用', async () => {
    const gate = createLlmGate(fakeRedis(), { total: 1, reservedInteractive: 0, pollMs: 5, maxWaitMs: { task: 30 } });
    const h = deferred();
    const first = gate.run('task', () => h.p);
    const measured: boolean[] = [];
    expect(await gate.run('task', async () => 'late', { onMeasured: (m) => measured.push(m.degraded) })).toBe('late');
    expect(measured).toEqual([true]);
    h.resolve();
    await first;
  });

  it('排队时取消 → 抛 AbortError，不占名额', async () => {
    const redis = fakeRedis();
    const gate = createLlmGate(redis, { total: 1, reservedInteractive: 0, pollMs: 5 });
    const h = deferred();
    const first = gate.run('task', () => h.p);
    const ac = new AbortController();
    const second = gate.run('task', async () => 'never', { signal: ac.signal });
    await tick();
    ac.abort();
    await expect(second).rejects.toThrow('aborted');
    h.resolve();
    await first;
    expect(redis.size()).toBe(0);
  });
});

describe('interactive 默认等待上限（3.5.1）', () => {
  it('对话排队超过 30 秒也不降级（默认 5 分钟）', async () => {
    let t = 0;
    const gate = createLlmGate(fakeRedis(), {
      total: 1, reservedInteractive: 0, pollMs: 1000,
      now: () => t, sleep: async (ms) => { t += ms; }, random: () => 0.5,
    });
    const h = deferred();
    const first = gate.run('task', () => h.p);
    const measured: Array<{ degraded: boolean; waitMs: number }> = [];
    const chat = gate.run('interactive', async () => 'hi', { onMeasured: (m) => measured.push(m) });
    // 让 chat 空转到 60 秒（假时钟），然后放行
    while (t < 60_000) await new Promise((r) => setTimeout(r, 0));
    h.resolve();
    await first;
    expect(await chat).toBe('hi');
    expect(measured[0]!.degraded).toBe(false);
    expect(measured[0]!.waitMs).toBeGreaterThanOrEqual(60_000);
  });
});

describe('releaseHoldMs（3.9.0：对齐网关的释放延迟）', () => {
  it('调用结束后名额再保留 holdMs，过期后才空出来', async () => {
    const redis = fakeRedis();
    let t = 1_000;
    const gate = createLlmGate(redis, { total: 1, reservedInteractive: 0, releaseHoldMs: 2_500, now: () => t, sleep: async (ms) => { t += ms; } });
    await gate.run('task', async () => 'ok');
    expect(await gate.inflight()).toBe(1);
    t += 2_000;
    expect(await gate.inflight()).toBe(1);
    t += 600;
    expect(await gate.inflight()).toBe(0);
  });

  it('默认 0：立刻归还（旧行为）', async () => {
    const redis = fakeRedis();
    const gate = createLlmGate(redis, { total: 1, reservedInteractive: 0, now: () => 5 });
    await gate.run('task', async () => 'ok');
    expect(await gate.inflight()).toBe(0);
  });

  it('保留期内第二个调用要排队，过期后拿到', async () => {
    const redis = fakeRedis();
    let t = 0;
    const gate = createLlmGate(redis, { total: 1, reservedInteractive: 0, releaseHoldMs: 2_500, pollMs: 100, now: () => t, sleep: async (ms) => { t += ms; }, random: () => 0.5 });
    await gate.run('task', async () => 1);
    const start = t;
    await gate.run('task', async () => 2);
    expect(t - start).toBeGreaterThanOrEqual(2_500);
  });
});

describe('3.15.9 额度耗尽不是并发超限', () => {
  it('isLlmQuotaExhausted 认 402 与明确的额度关键字', async () => {
    const { isLlmQuotaExhausted } = await import('./llm-gate.js');
    expect(isLlmQuotaExhausted(402, '')).toBe(true);
    expect(isLlmQuotaExhausted(429, '{"error":{"code":"insufficient_quota"}}')).toBe(true);
    expect(isLlmQuotaExhausted(400, '账户余额不足')).toBe(true);
    expect(isLlmQuotaExhausted(429, 'rate limit')).toBe(false);
    expect(isLlmQuotaExhausted(500, 'insufficient_quota')).toBe(false);
  });

  it('带额度关键字的 429 不再被排队当成「挤」去退避重排', async () => {
    const { isLlmConcurrencyLimit } = await import('./llm-gate.js');
    expect(isLlmConcurrencyLimit(429, 'insufficient_quota')).toBe(false);
    expect(isLlmConcurrencyLimit(429, 'too many requests')).toBe(true);
  });
});

describe('3.16 parseReasoningEffort', () => {
  it('low / medium / high 原样；off 类返回 null；未设置用默认；拼错报错', async () => {
    const { parseReasoningEffort } = await import('./llm-gate.js');
    expect(parseReasoningEffort('LOW', null)).toBe('low');
    expect(parseReasoningEffort(' medium ', null)).toBe('medium');
    expect(parseReasoningEffort('off', 'low')).toBeNull();
    expect(parseReasoningEffort('', 'low')).toBeNull();
    expect(parseReasoningEffort(undefined, 'medium')).toBe('medium');
    expect(() => parseReasoningEffort('hihg', null)).toThrow();
  });
});
