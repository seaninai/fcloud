// 重活令牌的租约漏洞（2026-12）：续约失败后，令牌和内存必须对得上。
//
// 线上问题：续约（每 20 秒一次）失败后只记一条日志就不再续，60 秒后租约被回收，
// 但沙箱里的重活还在跑 —— 内存没释放，同一份额度被用了两次。
//
// 修复后的语义：
//   1. 续约失败 → 立刻重试最多 3 次（间隔 2 秒）；
//   2. 仍失败 → 用同样的权重重新申请一次（不排队）；
//   3. 仍失败 → 中止这个重活（调 onLost，由调用方 kill 进程组）；
//   4. 持有超过 HEAVY_HOLD_ALERT_MS 的租约要能被告警读到（持有过久 = 卡住）。
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HEAVY_RENEW_RETRY_TIMES,
  DEFAULT_HEAVY_RENEW_RETRY_GAP_MS,
  createHeavyTokens,
  createMemoryHeavyStore,
} from './heavy-token.js';

/** 可控时钟 + 可控「心跳是否成功」的存储替身（包住内存实现）。
 *
 * `tryAcquire` 的第一轮是「初始拿令牌」，之后的轮次才是「续约失败后的重新申请」——
 * 所以用调用次数区分，而不是看 id。
 */
function flakyStore(opts: {
  now: () => number;
  /** 第 n 次心跳（1 起）返回什么：true / false / 'throw'。 */
  heartbeatFor?: (call: number) => boolean | 'throw';
  /** 重新申请（第二轮及之后的 tryAcquire）是否成功。 */
  reAcquireWorks?: boolean;
}) {
  const store = createMemoryHeavyStore({ now: opts.now });
  let heartbeats = 0;
  let tryAcquires = 0;
  const wrapped = {
    ...store,
    async heartbeat(id: string, nowMs: number, leaseMs: number): Promise<boolean> {
      heartbeats += 1;
      const verdict = opts.heartbeatFor?.(heartbeats) ?? true;
      if (verdict === 'throw') throw new Error('redis 连接重置');
      if (verdict === false) {
        // 模拟「租约已经不在」：让底层也忘掉它
        await store.release(id);
        return false;
      }
      return await store.heartbeat(id, nowMs, leaseMs);
    },
    async tryAcquire(input: Parameters<typeof store.tryAcquire>[0]) {
      tryAcquires += 1;
      // 第一轮 = 初始拿令牌；之后的 = 续约失败后的重新申请
      if (tryAcquires > 1 && opts.reAcquireWorks === false) return 0;
      return await store.tryAcquire(input);
    },
    get heartbeats() {
      return heartbeats;
    },
    get reAcquireCalls() {
      return Math.max(0, tryAcquires - 1);
    },
    expireAll: store.expireAll,
    expireQueueAlive: store.expireQueueAlive,
  };
  return wrapped;
}

describe('续约失败 → 重试 → 重新申请 → 中止（2026-12）', () => {
  it('续约重试 3 次仍失败、重新申请也失败 → 调 onLost（调用方据此 kill 进程组）', async () => {
    const t = { now: 0 };
    const store = flakyStore({
      now: () => t.now,
      // 所有心跳都失败（心跳存储挂了 / 租约被回收）
      heartbeatFor: () => false,
      reAcquireWorks: false,
    });
    const onLost = vi.fn();
    const tokens = createHeavyTokens(store as never, {
      total: 1,
      weights: { verify_browser: 1, verify_document: 1, render_video: 1, preview_video: 1, exec_build: 1 },
      leaseMs: 60_000,
      heartbeatMs: 20_000,
      // 单测不等真 2 秒
      renewRetryGapMs: 1,
      onLost,
      now: () => t.now,
      makeId: () => 'lease-1',
      log: () => {},
    });

    const lease = await tokens.acquire('verify_browser');
    expect(lease).not.toBeNull();
    // 手动触发一次「心跳失败」流程（真实路径由定时器触发，单测直接调更可控）
    const lost = await lease!.renewOrLose();
    expect(lost).toBe(true);
    expect(onLost).toHaveBeenCalledTimes(1);
    // 1 次常规续期 + 3 次重试
    expect(store.heartbeats).toBe(1 + 3);
    // 再重新申请一次（不排队）
    expect(store.reAcquireCalls).toBe(1);
    // 常量口径
    expect(DEFAULT_HEAVY_RENEW_RETRY_TIMES).toBe(3);
    expect(DEFAULT_HEAVY_RENEW_RETRY_GAP_MS).toBe(2_000);
  });

  it('续约失败但重新申请成功 → 继续执行，不调 onLost', async () => {
    const t = { now: 0 };
    const store = flakyStore({
      now: () => t.now,
      heartbeatFor: () => false,
      reAcquireWorks: true,
    });
    const onLost = vi.fn();
    const tokens = createHeavyTokens(store as never, {
      total: 1,
      weights: { verify_browser: 1, verify_document: 1, render_video: 1, preview_video: 1, exec_build: 1 },
      leaseMs: 60_000,
      heartbeatMs: 20_000,
      renewRetryGapMs: 1,
      onLost,
      now: () => t.now,
      makeId: () => 'lease-2',
      log: () => {},
    });
    const lease = await tokens.acquire('verify_browser');
    const lost = await lease!.renewOrLose();
    expect(lost).toBe(false);
    expect(onLost).not.toHaveBeenCalled();
    expect(store.reAcquireCalls).toBe(1);
  });

  it('正常续约成功时不触发重试也不调 onLost', async () => {
    const t = { now: 0 };
    const store = flakyStore({ now: () => t.now, heartbeatFor: () => true });
    const onLost = vi.fn();
    const tokens = createHeavyTokens(store as never, {
      total: 1,
      weights: { verify_browser: 1, verify_document: 1, render_video: 1, preview_video: 1, exec_build: 1 },
      leaseMs: 60_000,
      heartbeatMs: 20_000,
      onLost,
      now: () => t.now,
      makeId: () => 'lease-ok',
      log: () => {},
    });
    const lease = await tokens.acquire('verify_document');
    expect(await lease!.renewOrLose()).toBe(false);
    expect(onLost).not.toHaveBeenCalled();
  });
});

describe('持有过久（HEAVY_HOLD_ALERT_MS）', () => {
  it('租约快照带 grantedAt / heldMs，供告警判断是否卡住', async () => {
    const t = { now: 0 };
    const store = createMemoryHeavyStore({ now: () => t.now });
    const tokens = createHeavyTokens(store as never, {
      total: 2,
      weights: { verify_browser: 1, verify_document: 1, render_video: 1, preview_video: 1, exec_build: 1 },
      leaseMs: 60_000,
      heartbeatMs: 20_000,
      now: () => t.now,
      makeId: () => 'hold-1',
      log: () => {},
    });
    await tokens.acquire('verify_browser');
    // 15 分钟后（持续续约，租约没回收）
    t.now = 900_000;
    await store.heartbeat('hold-1', t.now, 60_000);
    const holds = await tokens.holds();
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ id: 'hold-1', weight: 1 });
    expect(holds[0]!.heldMs).toBe(900_000);
  });
});
