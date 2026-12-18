// 暂停时钟（2026-12）：把「等重活令牌」的时间从任务时长预算里摘出去。
//
// 问题：withOp 等令牌发生在 agent 干活**中途**。令牌不够时这一等就是几分钟，
// 而 runAgent 的 deadlineAt 是按墙钟算的（startedAt + maxDurationMs），
// 等待直接把这一轮的 15 分钟吃掉 —— 重活还没开始干，任务就到点了。
//
// 做法：lifecycle 创建**一份**时钟，同时交给 ops.withOp 与 runAgent：
//   - withOp 等令牌期间 pause()，拿到（或放弃）之后 resume()；
//   - runAgent 的 deadlineAt / 看门狗的计时都从「有效已用」算起（墙钟 − 累计暂停）。
//
// 为什么不用全局变量：同一进程里可能同时跑多个任务，全局暂停会互相污染
// （A 任务在排队，B 任务的时间也跟着不走）。时钟按任务创建，一次只服务一个任务。
//
// 可重入：pause() 用计数，嵌套调用（例如外层已暂停、内层又 pause）只在最外层生效，
// 避免「内层 resume 把外层的暂停也解除」。
export interface PauseClock {
  /** 开始暂停（可重入，计数 +1）。 */
  pause(): void;
  /** 结束暂停（计数 -1，归零时累计本次暂停时长）。 */
  resume(): void;
  /** 累计暂停毫秒数（暂停中时算到「此刻」）。 */
  pausedMs(): number;
  /** 此刻是否处于暂停中。 */
  isPaused(): boolean;
  /**
   * 从某个起点算「有效已用」毫秒数：`now - start - pausedMs()`。
   * 起点之前发生的暂停不该算进去吗？——算不进去也没关系：
   * 调用方都是「本任务开始之后」才可能暂停，且 pausedMs 只统计本时钟的暂停，
   * 而时钟是每个任务新建的，所以两者的起点天然一致。
   */
  elapsedSince(startMs: number): number;
  /** 在「暂停中」时调 fn，结束后自动 resume（异常也 resume）。 */
  during<T>(fn: () => Promise<T>): Promise<T>;
}

/** 建一份暂停时钟。`now` 只为单测注入（默认 Date.now）。 */
export function createPauseClock(now: () => number = Date.now): PauseClock {
  /** 暂停计数（>0 = 暂停中）。 */
  let depth = 0;
  /** 本次暂停开始的时刻（depth 从 0 → 1 时记录）。 */
  let pausedAt: number | null = null;
  /** 已经结束的暂停累计毫秒数。 */
  let accumulated = 0;

  const pausedMs = (): number => {
    const running = pausedAt === null ? 0 : Math.max(0, now() - pausedAt);
    return accumulated + running;
  };

  return {
    pause() {
      if (depth === 0) pausedAt = now();
      depth += 1;
    },
    resume() {
      if (depth === 0) return;
      depth -= 1;
      if (depth > 0 || pausedAt === null) return;
      accumulated += Math.max(0, now() - pausedAt);
      pausedAt = null;
    },
    pausedMs,
    isPaused: () => depth > 0,
    elapsedSince: (startMs) => Math.max(0, now() - startMs - pausedMs()),
    async during<T>(fn: () => Promise<T>): Promise<T> {
      this.pause();
      try {
        return await fn();
      } finally {
        this.resume();
      }
    },
  };
}

/** 不暂停的时钟（老调用方 / 单测不传时的默认值：行为与接入前完全一致）。 */
export const NO_PAUSE: PauseClock = {
  pause: () => {},
  resume: () => {},
  pausedMs: () => 0,
  isPaused: () => false,
  elapsedSince: (startMs) => Math.max(0, Date.now() - startMs),
  during: async (fn) => await fn(),
};
