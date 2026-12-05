// issue #109 第 4 条（后半）：worker 重启时，正在等容量的消息会自动回到队列。
//
// 新行为下「等容量」= 消息被 worker 领走、但**没有 ack**（unacked）。
// 进程一死 / 连接一断，broker 会把 unacked 退回 ready，新 worker 立刻能重新领到 ——
// 不需要任何显式的「放回队列」逻辑，也不会丢消息。
// 这个用例在真 broker 上把这条语义钉死（旧的 ack+requeue 做法测的是另一回事）。
//
// 跑法（默认跳过）：
//   QUEUE_INT_TEST=1 npx vitest run --config vitest.int.config.ts src/queue/capacity.redelivery.int.test.ts
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { SandboxCapacityError, type TaskMessage } from '@fcloud/shared';
import { createQueue, type Delivery } from './rabbit.js';
import { CapacityGate, CapacityWaitAborted, createWithCapacityWait } from './capacity.js';
import { rabbitContainer } from './rabbitmq-test-container.js';

const runnable = process.env.QUEUE_INT_TEST === '1';

const rabbit = rabbitContainer({ container: 'fcloud-r109-rabbitmq', port: 15698 });

/** 26 位、字典序即提交顺序（与 ULID 的长度一致，方便肉眼核对）。 */
const ids = ['01A'.padEnd(26, '0'), '02B'.padEnd(26, '0'), '03C'.padEnd(26, '0')];

describe.runIf(runnable)('issue #109 / 等容量的消息在 worker 重启后回到队列（真 Docker）', () => {
  beforeAll(async () => {
    await rabbit.start();
  }, 180_000);

  afterAll(async () => {
    await rabbit.stop();
  }, 60_000);

  it('三条未 ack 的消息：连接断开后回到 ready，重连后全部 redelivered', async () => {
    const first = createQueue(rabbit.url, { prefetchTasks: 3 });
    /** 领到但还没 ack 的消息（= 正在等容量）。 */
    const waiting: TaskMessage[] = [];
    const stopped = { value: false };
    const gate = new CapacityGate();

    try {
      await first.assertQueues();
      // 等容量：容量永远不足，只在原地退避。注意**从不 ack**。
      const onTask = async (d: Delivery): Promise<void> => {
        void createWithCapacityWait({
          lane: 'fcloud.tasks',
          orderId: d.message.taskId,
          gate,
          create: async () => {
            throw new SandboxCapacityError('沙箱容量已满（模拟）');
          },
          onWait: () => {
            waiting.push(d.message);
          },
          isAborted: () => stopped.value,
          sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 100))),
          now: () => Date.now(),
          baseDelayMs: 100,
          maxDelayMs: 100,
          maxWaitMs: 10 * 60_000,
        }).catch((e: Error) => {
          // 中止是预期路径（模拟 worker 退出）；其它错误要冒出来
          if (!(e instanceof CapacityWaitAborted)) throw e;
        });
      };
      await first.consume({ onTask, onRender: onTask });

      for (const [i, taskId] of ids.entries()) {
        await first.publishTask({ v: 1, taskId, type: 'site', attempt: 1 });
        // 发一条等一下，确保投递顺序（单队列本来就是顺序的，这里只是让失败更可读）
        if (i < ids.length - 1) await new Promise((r) => setTimeout(r, 50));
      }

      // 三条都被领走、都在等容量、都还 unacked
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && waiting.length < 3) await new Promise((r) => setTimeout(r, 100));
      expect(waiting.map((m) => m.taskId).sort(), '三条消息都应被领走（未 ack）').toEqual([...ids].sort());

      const held = await rabbit.queueStats();
      expect(held['fcloud.tasks'], `等容量期间：${JSON.stringify(held)}`).toMatchObject({ ready: 0, unacked: 3 });

      // ---------- 模拟 worker 被杀：停下来，然后直接断开连接（不给它 ack 的机会） ----------
      stopped.value = true;
    } finally {
      await first.close().catch(() => undefined);
    }

    // unacked 退回 ready：这就是「重启后消息自动回队列」的真值
    const readyDeadline = Date.now() + 15_000;
    let stats = await rabbit.queueStats();
    while (Date.now() < readyDeadline && !(stats['fcloud.tasks']?.ready === 3)) {
      await new Promise((r) => setTimeout(r, 200));
      stats = await rabbit.queueStats();
    }
    expect(stats['fcloud.tasks'], `断开后应全部回到 ready：${JSON.stringify(stats)}`).toMatchObject({
      ready: 3,
      unacked: 0,
      consumers: 0,
    });

    // ---------- 新 worker：重新领到三条，redelivered 全为 true ----------
    const second = createQueue(rabbit.url, { prefetchTasks: 3 });
    const got: Array<{ taskId: string; redelivered: boolean }> = [];
    try {
      await second.assertQueues();
      await second.consume({
        onTask: async (d) => {
          got.push({ taskId: d.message.taskId, redelivered: d.redelivered });
          d.ack();
        },
        onRender: async (d) => {
          got.push({ taskId: d.message.taskId, redelivered: d.redelivered });
          d.ack();
        },
      });
      const gotDeadline = Date.now() + 15_000;
      while (Date.now() < gotDeadline && got.length < 3) await new Promise((r) => setTimeout(r, 100));
    } finally {
      await second.close().catch(() => undefined);
    }

    // 不假设 broker 的重投顺序（那是 RabbitMQ 的实现细节），但三条都要回来、都标 redelivered
    expect(got.map((g) => g.taskId).sort()).toEqual([...ids].sort());
    expect(got.every((g) => g.redelivered), `应全部标记为重投：${JSON.stringify(got)}`).toBe(true);
  }, 300_000);
});
