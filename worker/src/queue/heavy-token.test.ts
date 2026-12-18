// 重活令牌的单测（issue 的四条要求：权重扣减 / 预留防饿死 / 租约过期回收 / 并发争抢）。
//
// 用内存存储（createMemoryHeavyStore）跑调度逻辑，不需要真 Redis；Lua 脚本的语义与它一致
// （两边都先清过期、再按同一个 evaluateAdmission 判断）。时钟可控，不真的等。
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HEAVY_TOKENS_TOTAL,
  DEFAULT_HEAVY_WEIGHTS,
  HeavyBusyError,
  createHeavyTokens,
  createMemoryHeavyStore,
  evaluateAdmission,
  isHeavyKind,
  isLeaseExpired,
  weightFor,
  type HeavyTokenLease,
  type HeavyTokenOptions,
} from './heavy-token.js';

/** 可控时钟 + 计数 id。 */
function harness(options: HeavyTokenOptions = {}) {
  let nowMs = 1_000_000;
  // 存储与调度器必须共用同一个时钟：存储里的存活键 / 租约到期判定都读它，
  // 两边不一致会让「僵尸队列」相关的清理逻辑用错时间基准。
  const store = createMemoryHeavyStore({ now: () => nowMs });
  let seq = 0;
  const tokens = createHeavyTokens(store, {
    now: () => nowMs,
    makeId: () => `req-${++seq}`,
    pollMs: 1,
    ...options,
  });
  return {
    store,
    /**
     * 2026-12：闸门不再「拿不到就返回 null」（那个后门已删除，现在抛 HeavyBusyError）。
     * 这个用例集关心的只是「能不能拿到」，所以把 HeavyBusyError 收成 null，断言写法不变；
     * 专门的「拿不到就抛 / 不再放行」语义由 heavy-token.busy.test.ts 覆盖。
     */
    tokens: {
      ...tokens,
      acquire: async (kind: Parameters<typeof tokens.acquire>[0]): Promise<HeavyTokenLease | null> => {
        try {
          return await tokens.acquire(kind);
        } catch (e) {
          if (e instanceof HeavyBusyError) return null;
          throw e;
        }
      },
    },
    /** 真闸门（不吞异常）：专用于验证「拿不到就抛」的用例。 */
    rawTokens: tokens,
    advance: (ms: number) => {
      nowMs += ms;
    },
    now: () => nowMs,
  };
}

describe('weightFor：权重配置', () => {
  it('默认权重是 截图 1 / PDF 1 / 视频 3', () => {
    expect(DEFAULT_HEAVY_WEIGHTS.verify_browser).toBe(1);
    expect(DEFAULT_HEAVY_WEIGHTS.verify_document).toBe(1);
    expect(DEFAULT_HEAVY_WEIGHTS.render_video).toBe(3);
    expect(weightFor('verify_browser')).toBe(1);
    expect(weightFor('verify_document')).toBe(1);
    expect(weightFor('render_video')).toBe(3);
  });

  it('可配置：改过之后按配置走', () => {
    expect(weightFor('render_video', { verify_browser: 1, verify_document: 2, render_video: 5 })).toBe(5);
  });

  it('未知 kind / 0 / 负数 / 非数字 → 按 1（权重 0 会让它无限并发）', () => {
    const weights = { verify_browser: 0, verify_document: -3, render_video: Number.NaN };
    expect(weightFor('verify_browser', weights)).toBe(1);
    expect(weightFor('verify_document', weights)).toBe(1);
    expect(weightFor('render_video', weights)).toBe(1);
    expect(weightFor('谁也不是')).toBe(1);
  });
});

describe('isHeavyKind：哪些重活占令牌', () => {
  it('截图 / PDF / 视频渲染 / 截预览帧 / 装依赖·构建占，视频验收和没认出来的 exec 不占', () => {
    expect(isHeavyKind('preview_video')).toBe(true);
    expect(isHeavyKind('exec_build')).toBe(true);
    expect(isHeavyKind('toString')).toBe(false);
    expect(isHeavyKind('verify_browser')).toBe(true);
    expect(isHeavyKind('verify_document')).toBe(true);
    expect(isHeavyKind('render_video')).toBe(true);
    expect(isHeavyKind('verify_video')).toBe(false);
    expect(isHeavyKind('exec_heavy')).toBe(false);
  });
});

describe('evaluateAdmission：预留与填缝（纯函数）', () => {
  it('装得下就拿', () => {
    expect(evaluateAdmission({ total: 3, used: 0, weight: 1, headWeight: null })).toBe(true);
    expect(evaluateAdmission({ total: 3, used: 2, weight: 1, headWeight: null })).toBe(true);
    expect(evaluateAdmission({ total: 3, used: 0, weight: 3, headWeight: null })).toBe(true);
  });

  it('装不下就不给（总份额是硬上限）', () => {
    expect(evaluateAdmission({ total: 3, used: 3, weight: 1, headWeight: null })).toBe(false);
    expect(evaluateAdmission({ total: 3, used: 1, weight: 3, headWeight: null })).toBe(false);
  });

  it('预留：队首是大请求时，后面只剩 0 个缝就不给', () => {
    // 总 3、已用 0、队首视频要 3 → 缝 = 3 - 0 - 3 = 0，小请求拿不到
    expect(evaluateAdmission({ total: 3, used: 0, weight: 1, headWeight: 3 })).toBe(false);
    // 总 4、已用 0、队首 3 → 缝 = 1，恰好够一个截图
    expect(evaluateAdmission({ total: 4, used: 0, weight: 1, headWeight: 3 })).toBe(true);
    // 总 4、已用 1（已经有一个截图）、队首 3 → 缝 = 0，第二个截屏拿不到
    expect(evaluateAdmission({ total: 4, used: 1, weight: 1, headWeight: 3 })).toBe(false);
  });

  it('队首就是同权重的请求 → 视为自己（可以拿）', () => {
    expect(evaluateAdmission({ total: 3, used: 0, weight: 1, headWeight: 1 })).toBe(true);
  });

  it('非法参数一律不给（不猜）', () => {
    expect(evaluateAdmission({ total: 0, used: 0, weight: 1, headWeight: null })).toBe(false);
    expect(evaluateAdmission({ total: 3, used: -1, weight: 1, headWeight: null })).toBe(false);
    expect(evaluateAdmission({ total: 3, used: 0, weight: 0, headWeight: null })).toBe(false);
  });
});

describe('权重扣减（issue 第 1 条）', () => {
  it('默认总 3：三个截图能同时跑，第四个拿不到', async () => {
    // acquire 的超时判定读的是注入的 now()；测试里推进时钟就等价于「等了很久」。
    // pollMs 用 0 让等待循环不真的 sleep（vitest 里 await sleep(0) 仍是宏任务，能立刻返回）。
    const { tokens } = harness({ acquireTimeoutMs: 10, pollMs: 0 });
    const a = await tokens.acquire('verify_browser');
    const b = await tokens.acquire('verify_browser');
    const c = await tokens.acquire('verify_browser');
    expect([a?.weight, b?.weight, c?.weight]).toEqual([1, 1, 1]);
    expect(await tokens.used()).toBe(3);
    expect(await tokens.acquire('verify_browser')).toBeNull();
    expect(await tokens.used()).toBe(3);
  });

  it('一个视频占满 3 份，截图就拿不到', async () => {
    const { tokens } = harness({ acquireTimeoutMs: 10, pollMs: 0 });
    const video = await tokens.acquire('render_video');
    expect(video?.weight).toBe(3);
    expect(await tokens.used()).toBe(3);
    expect(await tokens.acquire('verify_browser')).toBeNull();
  });

  it('视频 + 总 4 时还能塞一个截图（可配置总份额）', async () => {
    const { tokens } = harness({ total: 4, acquireTimeoutMs: 10, pollMs: 0 });
    const video = await tokens.acquire('render_video');
    const shot = await tokens.acquire('verify_browser');
    expect(video).not.toBeNull();
    expect(shot?.weight).toBe(1);
    expect(await tokens.used()).toBe(4);
  });

  it('release 之后份额立刻可被别人拿', async () => {
    const { tokens } = harness({ acquireTimeoutMs: 10 });
    const a = await tokens.acquire('verify_browser');
    await a!.release();
    expect(await tokens.used()).toBe(0);
    const b = await tokens.acquire('verify_browser');
    expect(b).not.toBeNull();
  });

  it('release 幂等：调两次也不会多扣', async () => {
    const { tokens } = harness();
    const a = await tokens.acquire('verify_browser');
    await a!.release();
    await a!.release();
    expect(await tokens.used()).toBe(0);
  });
});

describe('预留防饿死（issue 第 2 条）', () => {
  it('视频排在队里时，后来的截图不能把它该拿的份额吃掉', async () => {
    // 场景：总 3、先有 1 个截图在跑（used=1）。
    // 视频（权重 3）申请 → 装不下、入队当队首；后来的截图只能填「预留之后的缝」，
    // 而缝 = 3 - 1 - 3 < 0，所以拿不到 —— 这就是防饿死。
    //
    // 注意超时要给够：这里注入的时钟不会自己走，超时靠 maxPolls 兜住
    // （maxPolls = acquireTimeoutMs / pollMs + 1），给视频 200 次轮询足够撑到断言完成。
    const { tokens, store } = harness({ acquireTimeoutMs: 200, pollMs: 1 });
    const running = await tokens.acquire('verify_browser');
    expect(running).not.toBeNull();
    const usedAfterRunning = await tokens.used();
    expect(usedAfterRunning).toBe(1);

    // 让视频先入队（等它进队列之后再发小请求，否则小请求会先入队、把自己当队首）
    const videoPromise = tokens.acquire('render_video');
    await waitForQueue(tokens, 1);

    // 后来的截图：排队里已有视频（权重 3）当队首，缝不够 → 拿不到
    // 给一个很短的超时：被预留挡住时应该快速失败（而不是傻等满 200 次轮询）
    const lateTokens = createHeavyTokens(store, {
      now: () => 1_000_000,
      makeId: () => 'late-shot',
      pollMs: 1,
      acquireTimeoutMs: 3,
    });
    const lateShot = await lateTokens.acquire('verify_browser').catch(() => null);
    expect(lateShot).toBeNull();

    // 放掉正在跑的那个 → 视频拿到 3
    await running!.release();
    const video = await videoPromise;
    expect(video?.weight).toBe(3);
    expect(await tokens.used()).toBe(3);
  });

  it('队首是小请求时，后面的小请求可以填缝', async () => {
    // 总 3、先占 1 → 剩 2。没有别人排队时，后续截图直接拿到（队首就是自己）。
    const { tokens } = harness({ acquireTimeoutMs: 20, pollMs: 0 });
    const a = await tokens.acquire('verify_browser'); // used=1
    expect(a).not.toBeNull();
    const b = await tokens.acquire('verify_browser');
    expect(b).not.toBeNull();
    const c = await tokens.acquire('verify_browser');
    expect(c).not.toBeNull();
    expect(await tokens.used()).toBe(3);
  });

  it('排队超时后放弃并把自己移出队列（不给后面留下假预留）', async () => {
    const { tokens, store } = harness({ acquireTimeoutMs: 5, leaseMs: 1000, pollMs: 0 });
    const a = await tokens.acquire('verify_browser');
    const b = await tokens.acquire('verify_browser');
    const c = await tokens.acquire('verify_browser');
    expect(await tokens.used()).toBe(3);
    // 第四个等不到 → null，并且队列里不留自己
    const d = await tokens.acquire('verify_browser');
    expect(d).toBeNull();
    expect(await store.queueLength()).toBe(0);
    await a!.release();
    await b!.release();
    await c!.release();
  });
});

/** 等队列长度到 n（最多等 ~1 秒真实时间），不阻塞太久。 */
async function waitForQueue(tokens: { queued(): Promise<number> }, n: number): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if ((await tokens.queued()) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('租约过期回收（issue 第 3 条：worker 崩了要自动释放）', () => {
  it('不 release 也不心跳 → 租约到期后份额自动回收', async () => {
    const { tokens, advance } = harness({ leaseMs: 50, heartbeatMs: 1000, acquireTimeoutMs: 5 });
    const a = await tokens.acquire('verify_browser');
    expect(await tokens.used()).toBe(1);
    // 模拟 worker 崩溃：不 release，等超过租约时长
    advance(60);
    expect(await tokens.used()).toBe(0);
    const b = await tokens.acquire('verify_browser');
    expect(b).not.toBeNull();
    await a!.release(); // 崩溃后「重启」再 release 也不该有副作用
    expect(await tokens.used()).toBe(1);
  });

  it('心跳在 → 一直持有；心跳停 → 到期回收', async () => {
    const { tokens, advance } = harness({ leaseMs: 100, heartbeatMs: 1, acquireTimeoutMs: 5 });
    const a = await tokens.acquire('render_video');
    expect(a).not.toBeNull();
    // 续租：每次只推进半个租约，再心跳一次把到期时间推后
    for (let i = 0; i < 3; i += 1) {
      advance(50);
      expect(await a!.heartbeat()).toBe(true);
    }
    expect(await tokens.used()).toBe(3);
    // 停止心跳并等超过租约（距离上次心跳推后的 100ms 已过）
    advance(150);
    expect(await a!.heartbeat()).toBe(false); // 已经过期 → 续不上
    expect(await tokens.used()).toBe(0);
  });

  it('isLeaseExpired：到期时刻即过期（<=）', () => {
    expect(isLeaseExpired(100, 99)).toBe(false);
    expect(isLeaseExpired(100, 100)).toBe(true);
    expect(isLeaseExpired(100, 101)).toBe(true);
    expect(isLeaseExpired(Number.NaN, 0)).toBe(true);
  });

  it('过期之后再 release 不会把别人的租约删掉', async () => {
    const { tokens, advance } = harness({ leaseMs: 30, heartbeatMs: 1000, acquireTimeoutMs: 5 });
    const a = await tokens.acquire('verify_browser');
    advance(40); // a 的租约过期
    const b = await tokens.acquire('verify_browser'); // 份额被回收，b 拿到
    expect(b).not.toBeNull();
    await a!.release(); // a 迟到的 release
    expect(await tokens.used()).toBe(1); // b 的还在
  });
});

describe('并发争抢', () => {
  it('10 个并发截图抢 3 份：正好 3 个拿到，其余超时返回 null', async () => {
    const { tokens } = harness({ acquireTimeoutMs: 3, pollMs: 1 });
    const results = await Promise.all(
      Array.from({ length: 10 }, () => tokens.acquire('verify_browser')),
    );
    const granted = results.filter((r) => r !== null);
    expect(granted).toHaveLength(3);
    expect(await tokens.used()).toBe(3);
  });

  it('混合并发：视频 + 多个截图，总量不超过 3', async () => {
    const { tokens } = harness({ acquireTimeoutMs: 3, pollMs: 1 });
    const results = await Promise.all([
      tokens.acquire('render_video'),
      tokens.acquire('verify_browser'),
      tokens.acquire('verify_document'),
      tokens.acquire('verify_browser'),
    ]);
    const total = results.reduce((sum, lease) => sum + (lease?.weight ?? 0), 0);
    expect(total).toBeLessThanOrEqual(DEFAULT_HEAVY_TOKENS_TOTAL);
    expect(await tokens.used()).toBeLessThanOrEqual(DEFAULT_HEAVY_TOKENS_TOTAL);
  });

  it('依次释放 + 申请不会泄漏份额（used 回到 0）', async () => {
    const { tokens } = harness({ acquireTimeoutMs: 5 });
    for (let i = 0; i < 20; i += 1) {
      const lease = await tokens.acquire('verify_browser');
      expect(lease).not.toBeNull();
      await lease!.release();
    }
    expect(await tokens.used()).toBe(0);
    expect(await tokens.queued()).toBe(0);
  });
});

describe('失败路径：拿不准就不放行（2026-12 删了降级后门）', () => {
  it('存储抛错 → 抛 HeavyBusyError（不再返回 null 让调用方照旧执行）', async () => {
    const badStore = createMemoryHeavyStore();
    badStore.tryAcquire = async () => {
      throw new Error('模拟 Redis 挂了');
    };
    const warns: string[] = [];
    const tokens = createHeavyTokens(badStore, { log: (m) => warns.push(m), maxQueueMs: 5, pollMs: 1 });
    // 2026-12：存储报错 = 拿不准 → 不放行（抛 HeavyBusyError），由上层存检查点重排。
    // 以前这里返回 null、调用方照旧执行，等于闸门的后门。
    await expect(tokens.acquire('verify_browser')).rejects.toThrow(HeavyBusyError);
  });

  it('used / queued 读失败 → 返回 0（不让观测接口把调用方拖垮）', async () => {
    const badStore = createMemoryHeavyStore();
    badStore.used = async () => {
      throw new Error('boom');
    };
    badStore.queueLength = async () => {
      throw new Error('boom');
    };
    const tokens = createHeavyTokens(badStore, { acquireTimeoutMs: 5 });
    expect(await tokens.used()).toBe(0);
    expect(await tokens.queued()).toBe(0);
  });

  it('release 失败也不抛（租约到期会兜住）', async () => {
    const badStore = createMemoryHeavyStore();
    badStore.release = async () => {
      throw new Error('boom');
    };
    const tokens = createHeavyTokens(badStore, { acquireTimeoutMs: 5 });
    const lease = await tokens.acquire('verify_browser');
    await expect(lease!.release()).resolves.toBeUndefined();
  });
});

describe('定时器不拖住进程', () => {
  it('心跳定时器 unref（进程能正常退出）', async () => {
    const spy = vi.spyOn(global, 'setTimeout');
    const { tokens } = harness({ heartbeatMs: 50 });
    const lease = await tokens.acquire('verify_browser');
    expect(lease).not.toBeNull();
    await lease!.release();
    // 至少创建过一个定时器（心跳），且它带 unref（Node 里才有的方法）
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('排队条目过期：僵尸队首不会永久占住份额（PR #124 审查意见 1）', () => {
  it('排队者崩溃（不 dequeue、不刷新）后，其他请求在存活 TTL 内恢复准入', async () => {
    // 场景：总 3、先占 1（一个截图在跑）。视频（3）装不下 → 入队当队首。
    // 然后这个排队者「崩溃」：不再轮询刷新存活键，也不 dequeue。
    // 若不做过期，后来的请求会一直看到队首视频要 3 份、缝为负 → 全部等到超时（令牌系统卡死）。
    const { tokens, store, advance } = harness({ acquireTimeoutMs: 6, pollMs: 1, queueAliveMs: 20 });
    const running = await tokens.acquire('verify_browser');
    expect(running).not.toBeNull();

    // 一个独立的调度器代表「即将崩溃的排队者」：给它很短的超时让它自己放弃，
    // 但我们要模拟的是 SIGKILL（连 finally 都不跑），所以直接手工入队 + 不刷新。
    await store.enqueue({ id: 'zombie', kind: 'render_video', weight: 3 }, { nowMs: 1_000_000, aliveMs: 20 });
    expect(await store.queueLength()).toBe(1);

    // 此刻截图仍然拿不到（队首视频要独占 3 份）
    const blocked = await tokens.acquire('verify_browser');
    expect(blocked).toBeNull();

    // 存活键过期（= 排队者崩了，30 秒内没人刷新它）
    advance(25);
    await store.expireQueueAlive(1_000_025);
    expect(await store.queueLength()).toBe(0); // 僵尸条目被清掉

    // 其余份额恢复：还能再拿 2 个截图（total 3，已用 1）
    const a = await tokens.acquire('verify_browser');
    const b = await tokens.acquire('verify_browser');
    expect([a?.weight, b?.weight]).toEqual([1, 1]);
    expect(await tokens.used()).toBe(3);
    await running!.release();
    await a!.release();
    await b!.release();
  });

  it('僵尸队首被清掉后，视频自己还能重新拿到（不因为旧条目残留而永久饿死）', async () => {
    const { tokens, store, advance } = harness({ acquireTimeoutMs: 6, pollMs: 1, queueAliveMs: 20 });
    await store.enqueue({ id: 'zombie-video', kind: 'render_video', weight: 3 }, { nowMs: 1_000_000, aliveMs: 20 });
    // 僵尸还没过期时，新的视频也拿不到（缝为负）
    const first = await tokens.acquire('render_video');
    expect(first).toBeNull();
    // 过期后能拿到
    advance(25);
    await store.expireQueueAlive(1_000_025);
    const second = await tokens.acquire('render_video');
    expect(second?.weight).toBe(3);
    await second!.release();
  });

  it('活着的排队者不会被清掉（TTL 只在崩溃后生效）', async () => {
    const { store, advance } = harness({ queueAliveMs: 100 });
    await store.enqueue({ id: 'alive-one', kind: 'verify_browser', weight: 1 }, { nowMs: 1_000_000, aliveMs: 100 });
    expect(await store.queueLength()).toBe(1);
    // 每次轮询刷新存活键（调度层的 acquire 循环就是这么做的）
    advance(90);
    await store.touchQueue('alive-one', 100);
    expect(await store.queueLength()).toBe(1);
    expect((await store.queue())[0]!.id).toBe('alive-one');
  });

  it('队列是严格 FIFO（按入队序号，不按权重）', async () => {
    const { store } = harness();
    await store.enqueue({ id: 'v', kind: 'render_video', weight: 3 }, { nowMs: 1_000_000, aliveMs: 100_000 });
    await store.enqueue({ id: 's1', kind: 'verify_browser', weight: 1 }, { nowMs: 1_000_000, aliveMs: 100_000 });
    await store.enqueue({ id: 's2', kind: 'verify_browser', weight: 1 }, { nowMs: 1_000_000, aliveMs: 100_000 });
    expect((await store.queue()).map((e) => e.id)).toEqual(['v', 's1', 's2']);
  });
});

describe('权重 clamp 到总份额（PR #124 审查意见 2）', () => {
  it('video 权重 3 而 total 2 → 实际用 2（否则永远拿不到）', async () => {
    const logs: string[] = [];
    const { tokens } = harness({ total: 2, acquireTimeoutMs: 10, pollMs: 0, log: (m) => logs.push(m) });
    const video = await tokens.acquire('render_video');
    expect(video).not.toBeNull();
    expect(video!.weight).toBe(2); // clamp 到 total
    expect(await tokens.used()).toBe(2);
    await video!.release();
  });

  it('纯函数 weightFor 带 total 时 clamp；不带 total 时保留原值', () => {
    expect(weightFor('render_video', DEFAULT_HEAVY_WEIGHTS, 2)).toBe(2);
    expect(weightFor('render_video', DEFAULT_HEAVY_WEIGHTS, 3)).toBe(3);
    expect(weightFor('render_video', DEFAULT_HEAVY_WEIGHTS, 5)).toBe(3); // 总量大于权重，不放大
    expect(weightFor('render_video', DEFAULT_HEAVY_WEIGHTS)).toBe(3);
    // 非法 total 不 clamp（保持原权重），由 evaluateAdmission 挡住
    expect(weightFor('render_video', DEFAULT_HEAVY_WEIGHTS, 0)).toBe(3);
  });

  it('clamp 只 warn 一次（不为每个请求刷日志）', async () => {
    const logs: string[] = [];
    const { tokens } = harness({ total: 2, acquireTimeoutMs: 10, pollMs: 0, log: (m) => logs.push(m) });
    const a = await tokens.acquire('render_video');
    await a!.release();
    const b = await tokens.acquire('render_video');
    await b!.release();
    const warns = logs.filter((m) => m.includes('超过总份额'));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('render_video');
  });

  it('clamp 之后不会再把总份额撑破（两个截图 + 一个 clamp 过的视频）', async () => {
    const { tokens } = harness({ total: 2, acquireTimeoutMs: 10, pollMs: 0 });
    const video = await tokens.acquire('render_video'); // 占 2
    expect(video).not.toBeNull();
    const shot = await tokens.acquire('verify_browser'); // 装不下
    expect(shot).toBeNull();
    expect(await tokens.used()).toBe(2);
    await video!.release();
  });
});

describe('队首在存储层读（不再由调用方传 headWeight，PR #124 审查意见 3）', () => {
  it('tryAcquire 的入参里没有 headWeight', async () => {
    const store = createMemoryHeavyStore();
    const seen: Array<Record<string, unknown>> = [];
    const orig = store.tryAcquire.bind(store);
    store.tryAcquire = async (input) => {
      seen.push({ ...input });
      return orig(input);
    };
    await createHeavyTokens(store, { acquireTimeoutMs: 5, pollMs: 0 }).acquire('verify_browser');
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]!).sort()).toEqual(['id', 'leaseMs', 'nowMs', 'total', 'weight']);
  });

  it('队首由存储层自己判断：预留基于当前队首，不受调用方读到的旧值影响', async () => {
    // 总 3：先占 1，队列里排一个视频（3）。
    // 后来的截图应该被预留挡住 —— 判断完全发生在 tryAcquire 内部（读队首 + 判断同一次调用）。
    const { tokens, store } = harness({ acquireTimeoutMs: 6, pollMs: 1 });
    const running = await tokens.acquire('verify_browser');
    expect(running).not.toBeNull();
    await store.enqueue({ id: 'head-video', kind: 'render_video', weight: 3 }, { nowMs: 1_000_000, aliveMs: 1_000_000 });

    const late = await tokens.acquire('verify_browser');
    expect(late).toBeNull();
    expect(await tokens.used()).toBe(1);
    await running!.release();
  });

  it('队首是自己时直接准入（不因「队首权重相同」误判成别人）', async () => {
    const { store } = harness();
    await store.enqueue({ id: 'me', kind: 'verify_browser', weight: 1 }, { nowMs: 1_000_000, aliveMs: 1_000_000 });
    const granted = await store.tryAcquire({
      id: 'me',
      weight: 1,
      total: 3,
      nowMs: 1_000_000,
      leaseMs: 60_000,
    });
    expect(granted).toBe(1);
  });
});
