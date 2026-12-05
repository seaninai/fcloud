// 重连策略与自检计数（issue #101）。
//
// 这里测的是「重连该怎么等、自检该怎么数」这两件纯逻辑；
// 真实的 close/error 事件与 consume 重建在 rabbit.reconnect.test.ts（假的 amqplib 连接）与
// rabbit.reconnect.int.test.ts（真 RabbitMQ，重启一次）里。
import { describe, expect, it, vi } from 'vitest';
import {
  CONSUMER_CHECK_INTERVAL_MS,
  CONSUMER_CHECK_MAX_FAILURES,
  ConsumerHealthTracker,
  RECONNECT_BASE_DELAY_MS,
  RECONNECT_MAX_DELAY_MS,
  reconnectDelay,
  reconnectWithBackoff,
} from './reconnect.js';

describe('重连退避（#101 第 1 条）', () => {
  it('从 500ms 开始指数增长', () => {
    // random 固定 0.5 → 抖动系数 0.8 + 0.4*0.5 = 1.0，即不放大也不缩小
    const r = (): number => 0.5;
    expect(reconnectDelay(0, r)).toBe(500);
    expect(reconnectDelay(1, r)).toBe(1000);
    expect(reconnectDelay(2, r)).toBe(2000);
    expect(reconnectDelay(3, r)).toBe(4000);
    expect(reconnectDelay(4, r)).toBe(8000);
    expect(reconnectDelay(5, r)).toBe(16000);
  });

  it('封顶 30 秒（issue #101 的硬上限）', () => {
    const r = (): number => 0.5;
    for (const attempt of [6, 7, 20, 100]) {
      expect(reconnectDelay(attempt, r)).toBeLessThanOrEqual(RECONNECT_MAX_DELAY_MS);
    }
    expect(reconnectDelay(6, r)).toBe(30_000);
    expect(RECONNECT_MAX_DELAY_MS).toBe(30_000);
  });

  it('即使抖动放大 20% 也不超过上限', () => {
    // random = 1 → 系数 1.2，base 25000 * 1.2 = 30000，仍在限内
    expect(reconnectDelay(6, () => 1)).toBeLessThanOrEqual(RECONNECT_MAX_DELAY_MS);
    expect(reconnectDelay(6, () => 1)).toBe(30_000);
  });

  it('抖动有下界，不会退化成 0（否则会紧凑地打 broker）', () => {
    expect(reconnectDelay(0, () => 0)).toBeGreaterThanOrEqual(RECONNECT_BASE_DELAY_MS * 0.8);
    expect(reconnectDelay(5, () => 0)).toBeGreaterThan(0);
  });

  it('第一个间隔就是 500ms 量级（不是一上来就等 30 秒）', () => {
    expect(reconnectDelay(0)).toBeLessThanOrEqual(600);
  });
});

describe('重连循环（#101 第 1 条）', () => {
  it('第一次就成功时不再等待', async () => {
    const sleep = vi.fn(async () => {});
    const connect = vi.fn(async () => {});
    const result = await reconnectWithBackoff({ connect, isStopped: () => false, sleep });
    expect(result).toEqual({ ok: true });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('失败后会一直重试直到成功（没有次数上限）', async () => {
    const sleep = vi.fn(async () => {});
    let calls = 0;
    // 前 8 次都失败 —— 远超常见的「重试 3 次就放弃」
    const connect = vi.fn(async () => {
      calls += 1;
      if (calls <= 8) throw new Error('ECONNREFUSED');
    });
    const onFailure = vi.fn();
    const result = await reconnectWithBackoff({ connect, isStopped: () => false, sleep, onFailure });
    expect(result).toEqual({ ok: true });
    expect(connect).toHaveBeenCalledTimes(9);
    expect(onFailure).toHaveBeenCalledTimes(8);
  });

  it('每次失败的等待递增（500 → 1000 → 2000 …）', async () => {
    const delays: number[] = [];
    const sleep = vi.fn(async (ms: number) => {
      delays.push(ms);
    });
    let calls = 0;
    const connect = async (): Promise<void> => {
      calls += 1;
      if (calls <= 4) throw new Error('boom');
    };
    await reconnectWithBackoff({ connect, isStopped: () => false, sleep, random: () => 0.5 });
    expect(delays).toEqual([500, 1000, 2000, 4000]);
  });

  it('进程要退出时立刻停下（不再尝试连接）', async () => {
    const connect = vi.fn(async () => {});
    const result = await reconnectWithBackoff({ connect, isStopped: () => true, sleep: async () => {} });
    expect(result).toEqual({ ok: false, reason: 'stopped' });
    expect(connect).not.toHaveBeenCalled();
  });

  it('等待期间被要求在退出：不再进入下一轮连接', async () => {
    let stopped = false;
    const connect = vi.fn(async () => {
      throw new Error('still down');
    });
    const sleep = vi.fn(async () => {
      stopped = true; // 模拟等待期间收到 SIGTERM
    });
    const result = await reconnectWithBackoff({ connect, isStopped: () => stopped, sleep });
    expect(result).toEqual({ ok: false, reason: 'stopped' });
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('maxDelayMs 可调小（测试里不用真等 30 秒）', async () => {
    const delays: number[] = [];
    let calls = 0;
    await reconnectWithBackoff({
      connect: async () => {
        calls += 1;
        if (calls <= 3) throw new Error('x');
      },
      isStopped: () => false,
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0.5,
      maxDelayMs: 1000,
    });
    expect(Math.max(...delays)).toBeLessThanOrEqual(1000);
  });
});

describe('消费者自检计数（#101 第 2 条）', () => {
  it('连续 3 次不健康才要求退出', () => {
    const t = new ConsumerHealthTracker();
    expect(t.record(false)).toBe(false);
    expect(t.record(false)).toBe(false);
    expect(t.record(false)).toBe(true);
    expect(t.consecutiveFailures).toBe(3);
  });

  it('中间健康一次就清零（不是累计计数）', () => {
    const t = new ConsumerHealthTracker();
    t.record(false);
    t.record(false);
    expect(t.record(true)).toBe(false);
    expect(t.consecutiveFailures).toBe(0);
    // 再来两次还不够退出
    t.record(false);
    expect(t.record(false)).toBe(false);
    expect(t.record(false)).toBe(true);
  });

  it('默认阈值是 3，间隔是 30 秒（issue #101 的数值）', () => {
    expect(CONSUMER_CHECK_MAX_FAILURES).toBe(3);
    expect(CONSUMER_CHECK_INTERVAL_MS).toBe(30_000);
    const t = new ConsumerHealthTracker();
    expect(t.record(true)).toBe(false);
    expect(t.record(false)).toBe(false);
    expect(t.record(false)).toBe(false);
    expect(t.record(false)).toBe(true);
  });

  it('reset 清空计数', () => {
    const t = new ConsumerHealthTracker();
    t.record(false);
    t.record(false);
    t.reset();
    expect(t.consecutiveFailures).toBe(0);
    expect(t.record(false)).toBe(false);
  });
});
