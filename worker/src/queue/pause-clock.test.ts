// 暂停时钟的单测（2026-12）：等重活令牌的时间不算进任务时长。
//
// 背景：withOp 等令牌发生在 agent 干活中途，等待会吃掉每轮 15 分钟的时长预算。
import { describe, expect, it } from 'vitest';
import { NO_PAUSE, createPauseClock } from './pause-clock.js';

describe('createPauseClock', () => {
  it('暂停 3 分钟后有效已用少 3 分钟；暂停前 / 恢复后时间继续走', () => {
    const t = { now: 1_000_000 };
    const clock = createPauseClock(() => t.now);
    const start = t.now;

    // 先干 1 分钟
    t.now += 60_000;
    expect(clock.elapsedSince(start)).toBe(60_000);

    // 等令牌 3 分钟（暂停）
    clock.pause();
    t.now += 180_000;
    expect(clock.pausedMs()).toBe(180_000);
    // 暂停中的「有效已用」不增长
    expect(clock.elapsedSince(start)).toBe(60_000);

    clock.resume();
    // 恢复后再干 2 分钟
    t.now += 120_000;
    expect(clock.pausedMs()).toBe(180_000);
    expect(clock.elapsedSince(start)).toBe(60_000 + 120_000);
  });

  it('没有暂停时 elapsedSince 就是纯墙钟（deadline 不变）', () => {
    const t = { now: 5_000 };
    const clock = createPauseClock(() => t.now);
    t.now += 90_000;
    expect(clock.pausedMs()).toBe(0);
    expect(clock.elapsedSince(5_000)).toBe(90_000);
  });

  it('可重入：嵌套 pause 只在最外层生效，内层 resume 不解除外层暂停', () => {
    const t = { now: 0 };
    const clock = createPauseClock(() => t.now);

    clock.pause(); // depth 1，时刻 0
    t.now += 30_000;
    clock.pause(); // depth 2
    t.now += 30_000;
    clock.resume(); // depth 1：仍然暂停
    expect(clock.isPaused()).toBe(true);
    // 暂停中：60 秒全算暂停
    expect(clock.pausedMs()).toBe(60_000);

    t.now += 30_000;
    clock.resume(); // depth 0：本次暂停结束
    expect(clock.isPaused()).toBe(false);
    expect(clock.pausedMs()).toBe(90_000);

    // 之后再暂停只累计新的那段
    clock.pause();
    t.now += 10_000;
    clock.resume();
    expect(clock.pausedMs()).toBe(100_000);
  });

  it('多余的 resume 不会把累计值变成负数', () => {
    const t = { now: 0 };
    const clock = createPauseClock(() => t.now);
    clock.resume();
    clock.resume();
    expect(clock.pausedMs()).toBe(0);
    expect(clock.isPaused()).toBe(false);
  });

  it('during() 无论正常返回还是抛错都会恢复计时', async () => {
    const t = { now: 0 };
    const clock = createPauseClock(() => t.now);

    await clock.during(async () => {
      t.now += 45_000;
      return 'ok';
    });
    expect(clock.isPaused()).toBe(false);
    expect(clock.pausedMs()).toBe(45_000);

    await expect(
      clock.during(async () => {
        t.now += 15_000;
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(clock.isPaused()).toBe(false);
    expect(clock.pausedMs()).toBe(60_000);
  });

  it('NO_PAUSE 不做任何事（不传时钟的老调用方行为不变）', async () => {
    expect(NO_PAUSE.isPaused()).toBe(false);
    expect(NO_PAUSE.pausedMs()).toBe(0);
    await NO_PAUSE.during(async () => 'x');
    expect(await NO_PAUSE.during(async () => 'y')).toBe('y');
  });
});
