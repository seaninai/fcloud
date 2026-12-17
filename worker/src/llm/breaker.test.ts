// 3.15.9 模型熔断器：CLOSED → OPEN → HALF-OPEN → CLOSED 状态机，用内存版 Redis 跑。
import { describe, expect, it } from 'vitest';
import { breakerCooldownMs, createLlmBreaker, type BreakerRedis } from './breaker.js';

/** 带过期时间的内存 Redis（只实现熔断器用到的命令），时钟由测试推进。 */
function memoryRedis(clock: { now: number }) {
  const data = new Map<string, { v: string; exp: number | null }>();
  const live = (k: string) => {
    const e = data.get(k);
    if (e && e.exp !== null && e.exp <= clock.now) data.delete(k);
    return data.get(k);
  };
  const redis: BreakerRedis = {
    async get(k) { return live(k)?.v ?? null; },
    async set(k, v, ...args) {
      let exp: number | null = null;
      let nx = false;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === 'PX') exp = clock.now + Number(args[++i]);
        else if (args[i] === 'EX') exp = clock.now + Number(args[++i]) * 1000;
        else if (args[i] === 'NX') nx = true;
      }
      if (nx && live(k)) return null;
      data.set(k, { v, exp });
      return 'OK';
    },
    async del(...ks) { let n = 0; for (const k of ks) if (live(k) && data.delete(k)) n++; return n; },
    async incr(k) { const e = live(k); const n = Number(e?.v ?? 0) + 1; data.set(k, { v: String(n), exp: e?.exp ?? null }); return n; },
    async pttl(k) { const e = live(k); if (!e) return -2; return e.exp === null ? -1 : e.exp - clock.now; },
  };
  return redis;
}

function setup() {
  const clock = { now: 1_000_000 };
  const breaker = createLlmBreaker(memoryRedis(clock), { now: () => clock.now, baseCooldownMs: 60_000, maxCooldownMs: 15 * 60_000 });
  return { clock, breaker };
}

describe('createLlmBreaker', () => {
  it('从没熔断过：放行，status 为 null', async () => {
    const { breaker } = setup();
    expect(await breaker.check()).toEqual({ allow: true, probe: false });
    expect(await breaker.status()).toBeNull();
  });

  it('熔断后冷却期内全部拒绝，并告知还要等多久', async () => {
    const { breaker, clock } = setup();
    await breaker.trip('quota', 'HTTP 402');
    clock.now += 10_000;
    const d = await breaker.check();
    expect(d).toMatchObject({ allow: false, reason: 'quota' });
    expect(d.allow === false && d.retryInMs).toBe(50_000);
    expect(await breaker.status()).toMatchObject({ state: 'open', trips: 1, trip: { reason: 'quota' } });
  });

  it('冷却期过后进入半开：只放行一个探测任务，其他继续等', async () => {
    const { breaker, clock } = setup();
    await breaker.trip('quota', 'x');
    clock.now += 61_000;
    expect(await breaker.check()).toEqual({ allow: true, probe: true });
    expect(await breaker.check()).toMatchObject({ allow: false });
    expect(await breaker.status()).toMatchObject({ state: 'half-open' });
  });

  it('探测成功 → 闭合，之后全部放行', async () => {
    const { breaker, clock } = setup();
    await breaker.trip('auth', 'x');
    clock.now += 61_000;
    await breaker.check();
    await breaker.recordSuccess();
    expect(await breaker.check()).toEqual({ allow: true, probe: false });
    expect(await breaker.status()).toBeNull();
  });

  it('探测又失败 → 回到断开，冷却期翻倍', async () => {
    const { breaker, clock } = setup();
    await breaker.trip('quota', 'x');
    clock.now += 61_000;
    await breaker.check();
    await breaker.trip('quota', 'x');
    clock.now += 61_000;
    expect(await breaker.check()).toMatchObject({ allow: false });
    clock.now += 60_000;
    expect(await breaker.check()).toEqual({ allow: true, probe: true });
  });

  it('探测任务因为别的原因结束：交还租约，下一个任务可以接着探测', async () => {
    const { breaker, clock } = setup();
    await breaker.trip('quota', 'x');
    clock.now += 61_000;
    await breaker.check();
    await breaker.endProbe();
    expect(await breaker.check()).toEqual({ allow: true, probe: true });
  });

  it('Redis 出错时放行（fail-open），不因为熔断器自己坏了停掉业务', async () => {
    const broken = new Proxy({}, { get: () => async () => { throw new Error('redis down'); } }) as BreakerRedis;
    const breaker = createLlmBreaker(broken);
    expect(await breaker.check()).toEqual({ allow: true, probe: false });
    await expect(breaker.trip('quota', 'x')).resolves.toBeUndefined();
    expect(await breaker.status()).toBeNull();
  });

  it('没有 Redis：熔断器是空操作', async () => {
    const breaker = createLlmBreaker(null);
    await breaker.trip('quota', 'x');
    expect(await breaker.check()).toEqual({ allow: true, probe: false });
  });
});

describe('breakerCooldownMs', () => {
  it('1 分钟起步翻倍，封顶 15 分钟', () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => breakerCooldownMs(n, 60_000, 900_000) / 60_000)).toEqual([1, 2, 4, 8, 15, 15]);
  });
});
