// 排水（drain）：render 在等容量时，build / office 暂停建沙箱（issue #141）。
//
// 背景：`render` profile 要 1536Mi，正好等于配额总额 —— 它必须独占整个配额才能建出来。
// 而 build / office 的 prefetch=3 意味着它们总有任务在手，每次有沙箱销毁腾出空位，
// 它们会和 render 公平竞争，render 大概率抢不到（线上实测：视频排队 31 分钟才开始）。
//
// 覆盖 issue 要求的三种情况：
//   1. 排水期间 build 不抢位（关键：**不去 create**，而不是「抢了再让」）
//   2. 超时后恢复（10 分钟到点，build 恢复、render 继续等）
//   3. render 拿到容量后立即结束排水（build 不用白等满 10 分钟）
//
// 注意：**create 桩必须按泳道区分**。第一版测试所有泳道共用一个「前 N 次失败」的桩，
// render 第 2 次调用就成功 → 走快速路径、压根没进闸门 → 排水永远测不到（假绿）。
import { describe, expect, it } from 'vitest';
import {
  CapacityGate,
  DRAIN_MAX_MS,
  DRENCH_PRIORITIZED_LANE,
  createWithCapacityWait,
  type CreateWithCapacityWaitOptions,
} from './capacity.js';
import { SandboxCapacityError } from '@fcloud/shared';

const RENDER = DRENCH_PRIORITIZED_LANE;
const TASKS = 'fcloud.tasks';

/** 可控时钟 + 按泳道区分的 create 桩。 */
function harness(opts: { drainMaxMs?: number } = {}) {
  let nowMs = 1_000_000;
  const calls: Array<{ lane: string; ok: boolean }> = [];
  const failLanes = new Set<string>([TASKS, RENDER]); // 默认两条都满
  const gate = new CapacityGate({
    prioritizedLanes: [RENDER],
    drainMaxMs: opts.drainMaxMs ?? DRAIN_MAX_MS,
    now: () => nowMs,
  });
  const createFor = (lane: string) => async (): Promise<string> => {
    if (failLanes.has(lane)) {
      calls.push({ lane, ok: false });
      throw new SandboxCapacityError();
    }
    calls.push({ lane, ok: true });
    return `sbx-${calls.length}`;
  };
  return {
    gate,
    calls,
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
    free(lane: string) {
      failLanes.delete(lane);
    },
    createFor,
    /** 本泳道成功建出的次数。 */
    successes(lane: string): number {
      return calls.filter((c) => c.lane === lane && c.ok).length;
    },
  };
}

/** 默认 sleep 用真实短延时（让 await 链真的推进），时钟由 harness 控制。 */
const shortSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.min(5, Math.max(1, ms))));

function waitOpts(
  h: ReturnType<typeof harness>,
  lane: string,
  over: Partial<CreateWithCapacityWaitOptions<string>> = {},
): CreateWithCapacityWaitOptions<string> {
  return {
    lane,
    orderId: `${lane}-${Math.random().toString(36).slice(2, 8)}`,
    gate: h.gate,
    create: h.createFor(lane),
    onWait: () => {},
    isAborted: () => false,
    sleep: shortSleep,
    now: h.now,
    random: () => 0.5,
    baseDelayMs: 1,
    maxDelayMs: 1,
    maxWaitMs: 5_000,
    ...over,
  };
}

/** 等一小会儿真实时间，让两边循环都跑几轮。 */
const tick = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('排水：render 等容量时 build 不抢位', () => {
  it('排水生效期间 build **完全不调 create**（不是「抢一下再让」）', async () => {
    const h = harness();
    const drained: Array<{ by: string; sinceMs: number }> = [];

    // build 先入队等（它的 create 一直失败）
    const buildPromise = createWithCapacityWait(
      waitOpts(h, TASKS, { onDrained: (i) => void drained.push(i), maxWaitMs: 5_000 }),
    ).catch(() => null);
    await tick(10);
    // build 已经试过一次并失败
    expect(h.calls.filter((c) => c.lane === TASKS).length).toBeGreaterThan(0);

    // render 入队 → 触发排水
    const renderPromise = createWithCapacityWait(waitOpts(h, RENDER, { maxWaitMs: 5_000 })).catch(() => null);
    await tick(10);
    expect(h.gate.drainInfo()).toMatchObject({ lane: RENDER });

    // 关键断言：排水期间 build 的 create 调用次数不再增长
    const before = h.calls.filter((c) => c.lane === TASKS).length;
    await tick(30);
    expect(h.calls.filter((c) => c.lane === TASKS).length).toBe(before);
    // 而且 build 收到了 onDrained（说明它确实被压住并知情）
    expect(drained.length).toBeGreaterThan(0);
    expect(drained[0]!.by).toBe(RENDER);

    // 收尾：放开容量让两边结束
    h.free(TASKS);
    h.free(RENDER);
    await Promise.race([buildPromise, renderPromise, tick(80)]);
  });

  it('排水期间 build 不抢位时，render 拿到空位（build 全程不 success）', async () => {
    const h = harness();
    // 先让 build 失败入队
    const buildPromise = createWithCapacityWait(waitOpts(h, TASKS, { maxWaitMs: 5_000 })).catch(() => null);
    await tick(10);
    // render 入队，然后**只给 render 放开容量**
    const renderPromise = createWithCapacityWait(waitOpts(h, RENDER, { maxWaitMs: 5_000 })).catch(() => null);
    await tick(5);
    h.free(RENDER);
    const renderResult = await Promise.race([renderPromise, tick(60).then(() => 'timeout')]);
    // render 应当真的拿到了（而不是一直等）
    expect(h.successes(RENDER)).toBeGreaterThan(0);
    expect(renderResult).not.toBe('timeout');
    // 而 build 在此期间一次都没建成（它一直在被排水压着）
    expect(h.successes(TASKS)).toBe(0);

    h.free(TASKS);
    await Promise.race([buildPromise, tick(60)]);
  });
});

describe('排水：超时后恢复', () => {
  it('排水满 drainMaxMs 后，build 恢复建沙箱（不会再被压）', async () => {
    const h = harness({ drainMaxMs: 3_000 });
    const buildPromise = createWithCapacityWait(waitOpts(h, TASKS, { maxWaitMs: 5_000 })).catch(() => null);
    await tick(10);
    const renderPromise = createWithCapacityWait(waitOpts(h, RENDER, { maxWaitMs: 5_000 })).catch(() => null);
    await tick(10);
    expect(h.gate.drainInfo()).not.toBeNull();

    // 推进时钟超过 drainMaxMs：build 下一轮 drainState 会发现超时并清掉排水
    h.advance(3_100);
    expect(h.gate.drainState(TASKS, h.now()).draining).toBe(false);
    expect(h.gate.drainInfo()).toBeNull();

    // 排水结束后 build 能继续尝试（create 次数会涨）
    const before = h.calls.filter((c) => c.lane === TASKS).length;
    await tick(40);
    expect(h.calls.filter((c) => c.lane === TASKS).length).toBeGreaterThan(before);

    h.free(TASKS);
    h.free(RENDER);
    await Promise.race([buildPromise, renderPromise, tick(80)]);
  });

  it('超时结束事件由 render 自己取走并上报（只上报一次）', async () => {
    const h = harness({ drainMaxMs: 2_000 });
    h.gate.enter(RENDER, 'render-x'); // 直接入队 → 启动排水
    expect(h.gate.drainInfo()).not.toBeNull();

    h.advance(2_100);
    // 别的泳道（build）先撞见超时
    expect(h.gate.drainState(TASKS, h.now()).draining).toBe(false);
    // 结束事件挂在队列里，等排水者取
    const taken = h.gate.takeDrainEnd(RENDER);
    expect(taken).toMatchObject({ reason: 'timeout' });
    expect(taken!.sinceMs).toBeGreaterThanOrEqual(2_000);
    // 只上报一次
    expect(h.gate.takeDrainEnd(RENDER)).toBeNull();
  });
});

describe('排水：render 拿到容量后立即结束', () => {
  it('render 成功 → 排水立刻结束（reason=acquired），build 不用白等满 10 分钟', async () => {
    const h = harness({ drainMaxMs: 600_000 }); // 排水上限设得很长
    const ends: Array<{ reason: string; sinceMs: number }> = [];

    const buildPromise = createWithCapacityWait(waitOpts(h, TASKS, { maxWaitMs: 5_000 })).catch(() => null);
    await tick(10);
    const renderPromise = createWithCapacityWait(
      waitOpts(h, RENDER, { maxWaitMs: 5_000, onDrainEnd: (i) => void ends.push(i) }),
    );
    await tick(10);
    expect(h.gate.drainInfo()).not.toBeNull();

    // 腾出容量：只有 render 能建
    h.free(RENDER);
    const got = await Promise.race([renderPromise, tick(80).then(() => 'timeout')]);
    expect(got).not.toBe('timeout');

    // 排水立即结束（不是等到 600s）
    expect(h.gate.drainInfo()).toBeNull();
    expect(ends.length).toBeGreaterThan(0);
    expect(ends[0]!.reason).toBe('acquired');
    // 结束得很快（远小于 drainMaxMs）
    expect(ends[0]!.sinceMs).toBeLessThan(60_000);

    h.free(TASKS);
    await Promise.race([buildPromise, tick(80)]);
  });
});

describe('排水只影响别人，不压自己', () => {
  it('render 自己不会被自己的排水压住', () => {
    const h = harness();
    h.gate.enter(RENDER, 'render-y');
    expect(h.gate.drainState(RENDER, h.now()).draining).toBe(false); // 自己不受影响
    expect(h.gate.drainState(TASKS, h.now()).draining).toBe(true); // 别人被压
  });

  it('没有 render 在等时完全不排水（build 行为不变）', () => {
    const h = harness();
    expect(h.gate.drainInfo()).toBeNull();
    expect(h.gate.drainState(TASKS, h.now()).draining).toBe(false);
  });

  it('render 放弃等待（超时返回）时排水也结束，不会一直压着 build', async () => {
    const h = harness();
    const buildPromise = createWithCapacityWait(waitOpts(h, TASKS, { maxWaitMs: 5_000 })).catch(() => null);
    await tick(10);
    // render 的 maxWaitMs 极短 → 推进时钟让它超时返回，finally 里结束排水
    const renderPromise = createWithCapacityWait(waitOpts(h, RENDER, { maxWaitMs: 30 }));
    await tick(10);
    expect(h.gate.drainInfo()).not.toBeNull();

    h.advance(200); // 超过 render 的 maxWaitMs，它下一轮判定 timeout 后返回
    await Promise.race([renderPromise, tick(80)]);
    // render 放弃后，排水必须被清掉
    expect(h.gate.drainInfo()).toBeNull();

    h.free(TASKS);
    await Promise.race([buildPromise, tick(80)]);
  });
});
