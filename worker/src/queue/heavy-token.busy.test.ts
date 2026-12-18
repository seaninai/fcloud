// 漏洞 1（2026-12）：拿不到重活令牌不再放行。
//
// 以前的「放行后门」：等 HEAVY_ACQUIRE_TIMEOUT_MS（默认 120 秒）拿不到令牌就返回 null，
// withOp 照常执行 —— 等于高峰期额度满了还往里挤，闸门形同虚设。
//
// 现在的语义：
//   - 拿不到就一直排队，不放行；
//   - 排队总上限 HEAVY_MAX_QUEUE_MS（默认 10 分钟），超过就抛 HeavyBusyError；
//   - 调用方（lifecycle）把它当可重试错误：存检查点 → 带 resume 进 retry → attempt +1；
//   - 超重试上限写 failed，文案「服务器繁忙，已保存进度，稍后自动重试」。
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HEAVY_MAX_QUEUE_MS,
  HeavyBusyError,
  createHeavyTokens,
  createMemoryHeavyStore,
} from './heavy-token.js';

const WEIGHTS = { verify_browser: 1, verify_document: 1, render_video: 3, preview_video: 3, exec_build: 1 };

describe('拿不到令牌不放行（漏洞 1）', () => {
  it('额度满了：一直排队，不会返回 null 放行', async () => {
    const t = { now: 0 };
    const store = createMemoryHeavyStore({ now: () => t.now });
    const tokens = createHeavyTokens(store as never, {
      total: 1,
      weights: WEIGHTS,
      leaseMs: 60_000,
      heartbeatMs: 20_000,
      pollMs: 250,
      maxQueueMs: 10 * 60_000,
      now: () => t.now,
      makeId: (() => { let n = 0; return () => `id-${++n}`; })(),
      log: () => {},
    });

    // 占满唯一的一份
    const holder = await tokens.acquire('verify_browser');
    expect(holder).not.toBeNull();

    // 第二个请求：拿不到就排队（不返回 null），直到超过 maxQueueMs 抛 HeavyBusyError
    const started = t.now;
    let thrown: unknown = undefined;
    let grantedLease: unknown = null;
    const pending = tokens
      .acquire('verify_browser')
      .then((lease) => {
        grantedLease = lease;
      })
      .catch((error: unknown) => {
        thrown = error;
      });

    // 推进到队列上限之后
    t.now = started + DEFAULT_HEAVY_MAX_QUEUE_MS + 1_000;
    await pending;

    // 关键：绝不是「返回 null 然后调用方照旧执行」
    expect(grantedLease).toBeNull();
    expect(thrown).toBeInstanceOf(HeavyBusyError);
    await holder!.release();
  });

  it('HeavyBusyError 带 kind 与等待时长，便于日志与文案', async () => {
    const err = new HeavyBusyError({ kind: 'render_video', waitedMs: 600_000, queued: 2 });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('HeavyBusyError');
    expect(err.kind).toBe('render_video');
    expect(err.waitedMs).toBe(600_000);
    expect(err.message).toContain('render_video');
    expect(err.message).toContain('重活');
  });

  it('额度够时立刻拿到，不会因为「排队上限」误伤', async () => {
    const t = { now: 0 };
    const store = createMemoryHeavyStore({ now: () => t.now });
    const tokens = createHeavyTokens(store as never, {
      total: 3,
      weights: WEIGHTS,
      leaseMs: 60_000,
      heartbeatMs: 20_000,
      maxQueueMs: 10 * 60_000,
      now: () => t.now,
      log: () => {},
    });
    const lease = await tokens.acquire('verify_browser');
    expect(lease).not.toBeNull();
    expect(lease!.weight).toBe(1);
    await lease!.release();
  });

  it('默认排队上限是 10 分钟（超过就放弃，不放行）', () => {
    expect(DEFAULT_HEAVY_MAX_QUEUE_MS).toBe(10 * 60_000);
  });
});

describe('排队上限可配置（HEAVY_MAX_QUEUE_MS）', () => {
  it('配成 1 秒时，1 秒后抛 HeavyBusyError（而不是等 10 分钟）', async () => {
    const t = { now: 0 };
    const store = createMemoryHeavyStore({ now: () => t.now });
    const tokens = createHeavyTokens(store as never, {
      total: 1,
      weights: WEIGHTS,
      leaseMs: 60_000,
      heartbeatMs: 20_000,
      pollMs: 100,
      maxQueueMs: 1_000,
      now: () => t.now,
      log: () => {},
    });
    const holder = await tokens.acquire('verify_browser');
    let threw: unknown = null;
    const pending = tokens.acquire('verify_browser').catch((e: unknown) => {
      threw = e;
    });
    t.now += 2_000;
    await pending;
    expect(threw).toBeInstanceOf(HeavyBusyError);
    await holder!.release();
  });
});
