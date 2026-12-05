// 容量等待（issue #109）的单元测试：退避曲线、FIFO 闸门、创建循环的每个出口。
// 全部内存假实现，不碰 Docker / RabbitMQ，CI 里跑。
import { describe, expect, it } from 'vitest';
import { SandboxCapacityError } from '@fcloud/shared';
import {
  CAPACITY_RETRY_BASE_MS,
  CAPACITY_RETRY_MAX_MS,
  CapacityGate,
  CapacityWaitAborted,
  CapacityWaitCanceled,
  capacityRetryDelay,
  createWithCapacityWait,
  isCapacityError,
  type CreateWithCapacityWaitOptions,
} from './capacity.js';

describe('isCapacityError', () => {
  it('认 SandboxCapacityError 与同名错误（跨模块实例 / 序列化后只剩 name）', () => {
    expect(isCapacityError(new SandboxCapacityError('满了'))).toBe(true);
    const named = new Error('满了');
    named.name = 'SandboxCapacityError';
    expect(isCapacityError(named)).toBe(true);
  });

  it('其他错误不算', () => {
    expect(isCapacityError(new Error('镜像拉不下来'))).toBe(false);
    expect(isCapacityError('沙箱容量已满（字符串）')).toBe(false);
    expect(isCapacityError(null)).toBe(false);
  });
});

describe('capacityRetryDelay（5s → 30s 封顶）', () => {
  const fixed = (): number => 0.5; // 抖动系数 = 1.0，断言精确值

  it('指数退避：5s、10s、20s、30s，之后保持 30s', () => {
    const delays = [0, 1, 2, 3, 4, 5].map((n) => capacityRetryDelay(n, fixed));
    expect(delays).toEqual([5_000, 10_000, 20_000, 30_000, 30_000, 30_000]);
    expect(CAPACITY_RETRY_BASE_MS).toBe(5_000);
    expect(CAPACITY_RETRY_MAX_MS).toBe(30_000);
  });

  it('抖动在 ±20% 以内，且不超过上限', () => {
    for (const random of [0, 1]) {
      const d = capacityRetryDelay(0, () => random);
      expect(d).toBeGreaterThanOrEqual(4_000);
      expect(d).toBeLessThanOrEqual(6_000);
    }
    // 上限处抖动也不许超过 30s（issue #109 要求最长 30s）
    expect(capacityRetryDelay(10, () => 1)).toBe(30_000);
  });
});

describe('CapacityGate：同一泳道先来先做', () => {
  it('按任务 id（ULID）排队，即使到达顺序是反的', async () => {
    const gate = new CapacityGate();
    const c = gate.enter('fcloud.tasks', '03C');
    const a = gate.enter('fcloud.tasks', '01A');
    const b = gate.enter('fcloud.tasks', '02B');
    expect(gate.waiting('fcloud.tasks')).toBe(3);

    // 队首是 01A，另外两个要等
    await gate.waitTurn('fcloud.tasks', a);
    const order: string[] = [];
    const drain = async (w: typeof b, id: string): Promise<void> => {
      await gate.waitTurn('fcloud.tasks', w);
      order.push(id);
      gate.leave('fcloud.tasks', w);
    };
    void drain(b, '02B');
    void drain(c, '03C');
    gate.leave('fcloud.tasks', a);
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['02B', '03C']);
    expect(gate.waiting('fcloud.tasks')).toBe(0);
  });

  it('不同泳道互不阻塞（tasks 与 render 各自排队）', async () => {
    const gate = new CapacityGate();
    const t = gate.enter('fcloud.tasks', '01A');
    const r = gate.enter('fcloud.render', '00Z');
    await expect(gate.waitTurn('fcloud.render', r)).resolves.toBeUndefined();
    gate.leave('fcloud.render', r);
    await expect(gate.waitTurn('fcloud.tasks', t)).resolves.toBeUndefined();
    gate.leave('fcloud.tasks', t);
  });
});

/** 用假时钟驱动等待：sleep 只推进时间，不真的等。 */
function fakeClock(): { now: () => number; sleep: (ms: number) => Promise<void> } {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

function baseOptions(
  over: Partial<CreateWithCapacityWaitOptions<string>> & { create: () => Promise<string> },
): CreateWithCapacityWaitOptions<string> {
  const clock = fakeClock();
  return {
    lane: 'fcloud.tasks',
    orderId: '01A',
    gate: new CapacityGate(),
    onWait: () => undefined,
    isAborted: () => false,
    sleep: clock.sleep,
    now: clock.now,
    random: () => 0.5,
    baseDelayMs: CAPACITY_RETRY_BASE_MS,
    maxDelayMs: CAPACITY_RETRY_MAX_MS,
    maxWaitMs: 60_000,
    ...over,
  };
}

describe('createWithCapacityWait', () => {
  it('容量够：第一次就成功，不进闸门、不写排队提示', async () => {
    const waits: unknown[] = [];
    const result = await createWithCapacityWait(
      baseOptions({
        create: async () => 'sandbox',
        onWait: (i) => {
          waits.push(i);
        },
      }),
    );
    expect(result).toEqual({ ok: true, value: 'sandbox', waitedMs: 0, attempts: 1 });
    expect(waits).toHaveLength(0);
  });

  it('容量不足后恢复：退避重试，成功时带 waitedMs，onWait 只调一次', async () => {
    let calls = 0;
    const waits: unknown[] = [];
    const result = await createWithCapacityWait(
      baseOptions({
        orderId: '01A',
        create: async () => {
          calls += 1;
          if (calls < 3) throw new SandboxCapacityError('满了');
          return 'sandbox';
        },
        onWait: (i) => {
          waits.push(i);
        },
      }),
    );
    // 两次失败：等 5s + 10s 后第三次成功
    expect(result).toMatchObject({ ok: true, value: 'sandbox', waitedMs: 15_000, attempts: 3 });
    expect(waits).toHaveLength(1);
  });

  it('非容量错误：原样返回 error，不进等待', async () => {
    const waits: unknown[] = [];
    const result = await createWithCapacityWait(
      baseOptions({
        create: async () => {
          throw new Error('镜像拉不下来');
        },
        onWait: (i) => {
          waits.push(i);
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.reason).toBe('error');
    expect(result.error.message).toBe('镜像拉不下来');
    expect(waits).toHaveLength(0);
  });

  it('等满上限：返回 timeout（调用方据此退回 retry 队列）', async () => {
    const result = await createWithCapacityWait(
      baseOptions({
        create: async () => {
          throw new SandboxCapacityError('一直满');
        },
        maxWaitMs: 20_000,
      }),
    );
    // 5s → 10s（累计 15s）→ 下一次 20s 会超过上限，直接放弃
    expect(result).toMatchObject({ ok: false, reason: 'timeout', waitedMs: 15_000, attempts: 3 });
  });

  it('等待期间中止：抛 CapacityWaitAborted（调用方不 ack）', async () => {
    let aborted = false;
    await expect(
      createWithCapacityWait(
        baseOptions({
          create: async () => {
            aborted = true;
            throw new SandboxCapacityError('满了');
          },
          isAborted: () => aborted,
        }),
      ),
    ).rejects.toBeInstanceOf(CapacityWaitAborted);
  });

  it('等待期间取消：抛 CapacityWaitCanceled（调用方写 canceled）', async () => {
    await expect(
      createWithCapacityWait(
        baseOptions({
          create: async () => {
            throw new SandboxCapacityError('满了');
          },
          isCanceled: async () => true,
        }),
      ),
    ).rejects.toBeInstanceOf(CapacityWaitCanceled);
  });

  it('已经有任务在等容量时，新到的不抢跑（即使这次 create 本来能成功）', async () => {
    const gate = new CapacityGate();
    const ahead = gate.enter('fcloud.tasks', '01A'); // 模拟队首正在退避
    let created = 0;
    const pending = createWithCapacityWait(
      baseOptions({
        gate,
        orderId: '02B',
        create: async () => {
          created += 1;
          return 'sandbox';
        },
      }),
    );

    // 排队中：一次 create 都还没试过
    await new Promise((r) => setTimeout(r, 0));
    expect(created).toBe(0);

    // 前面的任务离开后才轮到它
    gate.leave('fcloud.tasks', ahead);
    await expect(pending).resolves.toMatchObject({ ok: true, value: 'sandbox', attempts: 1 });
    expect(created).toBe(1);
  });

  it('等待中遇到别的错误也会离开闸门，后面排队的任务不会被卡死', async () => {
    const gate = new CapacityGate();
    let calls = 0;
    const result = await createWithCapacityWait(
      baseOptions({
        gate,
        create: async () => {
          calls += 1;
          if (calls === 1) throw new SandboxCapacityError('满了');
          throw new Error('k8s API 500');
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.reason).toBe('error');
    expect(result.error.message).toBe('k8s API 500');
    expect(gate.waiting('fcloud.tasks')).toBe(0);
  });
});
