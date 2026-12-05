import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAlertLoop } from './loop.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('60 秒告警循环', () => {
  it('每 60 秒检查一次；stop 后不再运行', async () => {
    const runOnce = vi.fn(async () => undefined);
    const loop = startAlertLoop({ engine: { runOnce }, logger, intervalMs: 60_000 });

    await vi.advanceTimersByTimeAsync(180_000);
    expect(runOnce).toHaveBeenCalledTimes(3);

    loop.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runOnce).toHaveBeenCalledTimes(3);
  });

  it('上一轮没结束时跳过本轮，不并发', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runOnce = vi.fn(() => gate);
    const loop = startAlertLoop({ engine: { runOnce }, logger, intervalMs: 60_000 });

    const first = loop.runNow();
    await loop.runNow(); // running=true，直接返回
    expect(runOnce).toHaveBeenCalledTimes(1);

    release();
    await first;
    await loop.runNow();
    expect(runOnce).toHaveBeenCalledTimes(2);
    loop.stop();
  });

  it('单轮异常不会停掉循环', async () => {
    const runOnce = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(undefined);
    const loop = startAlertLoop({ engine: { runOnce }, logger, intervalMs: 60_000 });

    await loop.runNow();
    expect(logger.warn).toHaveBeenCalledWith('告警检查异常：Error');

    await vi.advanceTimersByTimeAsync(60_000);
    expect(runOnce).toHaveBeenCalledTimes(2);
    loop.stop();
  });

  it('stop 之后 runNow 也是空操作', async () => {
    const runOnce = vi.fn(async () => undefined);
    const loop = startAlertLoop({ engine: { runOnce }, logger, intervalMs: 60_000 });
    loop.stop();
    await loop.runNow();
    expect(runOnce).not.toHaveBeenCalled();
  });
});
