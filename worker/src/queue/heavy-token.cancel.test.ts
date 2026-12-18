// 重活令牌：排队可取消（review 阻塞项 7）+ 续约与 release 的竞态（小问题 2）+ HeavyHold.taskId（阻塞项 4 的一部分）。
//
// 1. `acquire(kind, { signal })`：排队（含退避 sleep）期间 abort → **立刻**抛 HeavyCanceledError，
//    并且主动把自己那条队列条目删掉（不能靠 30 秒的存活键兜底，否则它还会替别人预留份额）。
// 2. 进来就已经 aborted → 立刻抛，**不入队**。
// 3. 不传 signal → 行为与以前完全一致（排队到上限仍抛 HeavyBusyError，不是取消）。
// 4. `renewOrLose` 的重新申请返回时如果调用方已经 release 了 → 刚拿到的租约立刻还回去，
//    且**不触发 onLost**（onLost 的语义是「干到一半令牌被收回」，不是「我们不要了」）。
// 5. `holds()` 带 taskId（「单令牌占用超 15 分钟」告警靠它定位任务）。
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HEAVY_MAX_QUEUE_MS,
  HeavyBusyError,
  HeavyCanceledError,
  isHeavyCanceledError,
  createHeavyTokens,
  createMemoryHeavyStore,
  type HeavyTokenLease,
  type HeavyTokenOptions,
} from './heavy-token.js';

const WEIGHTS = { verify_browser: 1, verify_document: 1, render_video: 3, preview_video: 3, exec_build: 1 };

/** 可控时钟 + 计数 id（与 heavy-token.test.ts 的 harness 同口径）。 */
function harness(options: HeavyTokenOptions = {}) {
  let nowMs = 1_000_000;
  const store = createMemoryHeavyStore({ now: () => nowMs });
  let seq = 0;
  const tokens = createHeavyTokens(store, {
    now: () => nowMs,
    makeId: () => `req-${++seq}`,
    ...options,
  });
  return { store, tokens, now: () => nowMs, advance: (ms: number) => { nowMs += ms; } };
}

/** 等到队列里有 n 条（最多等 ~1 秒真实时间）。 */
async function waitForQueue(get: () => Promise<number>, n: number): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if ((await get()) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('acquire 支持 AbortSignal（排队可被打断）', () => {
  it('排队中被 abort：立刻 reject 成 HeavyCanceledError（不等到排队上限），队列条目也被清掉', async () => {
    // pollMs 故意设成 5 秒：没有可被打断的 sleep 时，一次轮询就要等 5 秒才醒。
    const { tokens, store, now } = harness({ total: 1, weights: WEIGHTS, pollMs: 5_000, maxQueueMs: DEFAULT_HEAVY_MAX_QUEUE_MS });
    const holder = await tokens.acquire('verify_browser');
    expect(holder.weight).toBe(1);

    const ctl = new AbortController();
    const startedAt = Date.now();
    const pending = tokens
      .acquire('verify_browser', { signal: ctl.signal })
      .then(() => 'acquired' as const, (e: unknown) => e);

    // 等它真的入队（否则 abort 会走「还没入队」的分支，测不到 sleep 被唤醒）
    await waitForQueue(() => tokens.queued(), 1);
    expect(await store.queueLength()).toBe(1);

    ctl.abort();
    const outcome = await pending;
    const elapsed = Date.now() - startedAt;

    expect(outcome).toBeInstanceOf(HeavyCanceledError);
    // 关键：不是「服务器忙」（否则上层会把它当可重试、把已取消的任务重排一遍）
    expect(outcome).not.toBeInstanceOf(HeavyBusyError);
    expect((outcome as HeavyCanceledError).kind).toBe('verify_browser');
    // 立刻醒：远小于一次轮询间隔（5 秒），更远小于 10 分钟排队上限
    expect(elapsed).toBeLessThan(1_000);
    // 自己的队列条目必须被主动删掉（不能等 30 秒存活键过期挡着别人）
    expect(await store.queueLength()).toBe(0);
    expect(await store.queue()).toHaveLength(0);
    // 没白拿份额：被取消的请求不该留租约
    expect(await store.used(now())).toBe(1); // 只有 holder 那份
    await holder.release();
  });

  it('传入已经 aborted 的 signal：立刻 reject，且完全不进队列、不碰存储租约', async () => {
    const { tokens, store, now } = harness({ total: 1, weights: WEIGHTS, pollMs: 250 });
    const ctl = new AbortController();
    ctl.abort();
    await expect(tokens.acquire('verify_browser', { signal: ctl.signal })).rejects.toBeInstanceOf(HeavyCanceledError);
    expect(await store.queueLength()).toBe(0);
    expect(await store.used(now())).toBe(0);
    // 错误文案要能看出来这是「被取消」而不是「忙」
    const err = await tokens.acquire('verify_browser', { signal: ctl.signal }).catch((e: unknown) => e as Error);
    expect((err as Error).name).toBe('HeavyCanceledError');
    expect((err as Error).message).toContain('取消');
  });

  it('isHeavyCanceledError 能认出来（instanceof 与 name 两种都算）', () => {
    expect(isHeavyCanceledError(new HeavyCanceledError({ kind: 'verify_browser' }))).toBe(true);
    // 跨模块实例 / 序列化后重建的错误只剩 name（上层靠它也能判对）
    const rebuilt = Object.assign(new Error('x'), { name: 'HeavyCanceledError' });
    expect(isHeavyCanceledError(rebuilt)).toBe(true);
    expect(isHeavyCanceledError(new HeavyBusyError({ kind: 'verify_browser', waitedMs: 1 }))).toBe(false);
    expect(isHeavyCanceledError(new Error('别的错'))).toBe(false);
    expect(isHeavyCanceledError(null)).toBe(false);
  });

  it('不传 signal：行为与以前一致（排队到上限仍抛 HeavyBusyError）', async () => {
    const { tokens, store, advance } = harness({ total: 1, weights: WEIGHTS, pollMs: 100, maxQueueMs: 1_000 });
    const holder = await tokens.acquire('verify_browser');
    let thrown: unknown = null;
    const pending = tokens.acquire('verify_browser').catch((e: unknown) => {
      thrown = e;
    });
    advance(2_000); // 越过排队上限
    await pending;
    expect(thrown).toBeInstanceOf(HeavyBusyError);
    expect(thrown).not.toBeInstanceOf(HeavyCanceledError);
    expect(await store.queueLength()).toBe(0);
    await holder.release();
  });

  it('排队成功拿到令牌后，abort 监听被移除（不在调用方的 signal 上泄漏 listener）', async () => {
    const { tokens } = harness({ total: 1, weights: WEIGHTS, pollMs: 20, maxQueueMs: 10_000 });
    const holder = await tokens.acquire('verify_browser');
    const ctl = new AbortController();
    const removed = vi.fn();
    const origRemove = ctl.signal.removeEventListener.bind(ctl.signal);
    ctl.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
      removed();
      return origRemove(...args);
    }) as typeof ctl.signal.removeEventListener;

    const pending = tokens.acquire('verify_browser', { signal: ctl.signal });
    await waitForQueue(() => tokens.queued(), 1);
    await holder.release(); // 放开份额 → 排队者拿到令牌
    const lease = await pending;
    expect(lease.kind).toBe('verify_browser');
    expect(removed).toHaveBeenCalled(); // finally 里 dispose 过
    // 拿到之后再 abort 不该有副作用
    ctl.abort();
    expect(await tokens.used()).toBe(1);
    await lease.release();
  });
});

describe('renewOrLose：重新申请返回时已 release（release 与续约的竞态）', () => {
  it('已 release → 刚拿到的租约立刻被还回去，onLost 不被调用', async () => {
    const nowMs = { now: 0 };
    const store = createMemoryHeavyStore({ now: () => nowMs.now });
    let lease: HeavyTokenLease | null = null;
    let tryAcquires = 0;
    const wrapped = {
      ...store,
      /** 心跳一律失败：把 renewOrLose 推到「重新申请」这一步。 */
      async heartbeat(): Promise<boolean> {
        return false;
      },
      async tryAcquire(input: Parameters<typeof store.tryAcquire>[0]): Promise<number> {
        tryAcquires += 1;
        // 第 1 次 = 初始拿令牌；第 2 次 = 续约失败后的重新申请
        if (tryAcquires > 1) await lease!.release(); // 模拟「申请期间调用方已经 release」
        return await store.tryAcquire(input);
      },
    };
    const onLost = vi.fn();
    const tokens = createHeavyTokens(wrapped, {
      total: 1,
      weights: WEIGHTS,
      leaseMs: 60_000,
      heartbeatMs: 20_000,
      renewRetryGapMs: 1, // 别真等 2 秒
      onLost,
      now: () => nowMs.now,
      makeId: () => 'race-1',
      log: () => {},
    });

    lease = await tokens.acquire('verify_browser');
    const lost = await lease.renewOrLose();

    // 返回 false = 「没丢令牌」；调用方已经 release 了，不应该再被判定成「中途被收回」
    expect(lost).toBe(false);
    expect(onLost).not.toHaveBeenCalled();
    // 关键：重新申请到的那份租约必须已经被还回去（否则没人用却占满 leaseMs）
    expect(await store.used(nowMs.now)).toBe(0);
    expect(await store.heartbeat('race-1', nowMs.now, 60_000)).toBe(false);
    // holds() 里也不该再有它（release 时 dropHold 过）
    expect(await tokens.holds()).toHaveLength(0);
  });
});

describe('HeavyHold 带 taskId（告警定位到具体任务）', () => {
  it('acquire 传 taskId → holds() 带上它（type + 组装）', async () => {
    // total 3 = 视频的满权重（total 更小会被 clamp，就测不到 weight 3 了）
    const { tokens } = harness({ total: 3, weights: WEIGHTS, makeId: () => 'hold-task-1' });
    const lease = await tokens.acquire('render_video', { taskId: 'task-abc' });
    const holds = await tokens.holds();
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ id: 'hold-task-1', kind: 'render_video', weight: 3, taskId: 'task-abc' });
    await lease.release();
  });

  it('不传 taskId（向后兼容）→ 空串，而不是 undefined（类型上是必有字段）', async () => {
    const { tokens } = harness({ total: 2, weights: WEIGHTS, makeId: () => 'hold-no-task' });
    const lease = await tokens.acquire('verify_browser');
    const holds = await tokens.holds();
    expect(holds[0]!.taskId).toBe('');
    await lease.release();
  });
});
