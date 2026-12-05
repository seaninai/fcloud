// issue #101 的集成测试：RabbitMQ 重启后消费者必须回来。
//
// 线上事故：CPU 打满时 RabbitMQ 被 kubelet 重启，worker 只等 3 秒重连一次 ——
// 那时 broker 还没起来，`consume()` 抛错后再没人管，consumers 永远 = 0，任务全卡排队。
//
// 这个用例真起一个**专用** RabbitMQ 容器（名字带 fcloud-r101- 前缀，跑完删掉），
// 连续重启两次（第二次在第一次恢复后立刻发生，模拟 flapping），断言：
//   1. 每次重启后 consumers 都回到 1（靠 list_queues 查，不是看日志）
//   2. 重启后新投递的任务能被消费
//
// 为什么用真的 Docker 容器而不是 mock：这个 bug 的本质是「broker 真的不在了」，
// mock 掉的正是要测的那个条件。io 上也比 mock 更可信 —— 端口真的关掉、进程真的死。
//
// 跑法（默认跳过，避免在没 Docker / 没镜像的环境里红）：
//   QUEUE_INT_TEST=1 npx vitest run --config vitest.int.config.ts src/queue/rabbit.reconnect.int.test.ts
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createQueue, type Delivery } from './rabbit.js';
import { reconnectWithBackoff } from './reconnect.js';
import { rabbitContainer } from './rabbitmq-test-container.js';
import type { TaskMessage } from '@fcloud/shared';

const runnable = process.env.QUEUE_INT_TEST === '1';

/** 专用容器：名字带固定前缀，结束后按名字清理，不碰 fcloud-dev / fcloud-e2e。 */
const rabbit = rabbitContainer({ container: 'fcloud-r101-rabbitmq', port: 15699 });
const AMQP_URL = rabbit.url;

describe.runIf(runnable)('issue #101 / RabbitMQ 重启后消费者必须回来（真 Docker）', () => {
  beforeAll(async () => {
    // 已有健康容器就复用，没有才自己起 —— Windows + Docker Desktop 上
    // 「删卷后立刻用同名重建」会偶发 eacces，细节见 rabbitmq-test-container.ts。
    await rabbit.start();
  }, 180_000);

  afterAll(async () => {
    await rabbit.stop();
  }, 60_000);

  it('连续重启两次：每次 consumers 都回到 1，且新任务仍能被消费', async () => {
    const received: TaskMessage[] = [];
    let queue: ReturnType<typeof createQueue> | null = null;
    const onDelivery = async (d: Delivery): Promise<void> => {
      received.push(d.message);
      d.ack();
    };

    try {
      // ---------- 建立初始消费者 ----------
      queue = createQueue(AMQP_URL, { prefetchTasks: 5 });
      await queue.assertQueues();
      await queue.consume({ onTask: onDelivery, onRender: onDelivery });

      const initial = await rabbit.consumerCounts();
      expect(initial['fcloud.tasks'], `初始 tasks consumers：${JSON.stringify(initial)}`).toBe(1);
      expect(initial['fcloud.render']).toBe(1);

      // 记录断线事件（用来确认「我们真的感知到了重启」而不是碰巧一直连着）
      const disconnects: string[] = [];
      queue.onDisconnect((r) => disconnects.push(r));

      for (const round of [1, 2] as const) {
        // ---------- 重启 broker（模拟 kubelet 重启 RabbitMQ） ----------
        await rabbit.docker(['restart', rabbit.container]);
        await rabbit.waitReady();

        // 重启后旧连接必然失效：worker 应该已经感知到断线
        expect(disconnects.length, `第 ${round} 次重启后应至少收到一次断线事件`).toBeGreaterThanOrEqual(round);

        // ---------- 用退避循环重连（与 worker main.ts 同一条路径） ----------
        // 注意：这里重连时队列也丢了（容器是新的），所以 consume 前要重新声明。
        const result = await reconnectWithBackoff({
          connect: async () => {
            await queue!.assertQueues();
            await queue!.consume({ onTask: onDelivery, onRender: onDelivery });
          },
          isStopped: () => false,
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        });
        expect(result.ok, `第 ${round} 次重启后重连失败`).toBe(true);

        // ---------- 断言：consumers 回到 1 ----------
        // 给 broker 一点时间把 consumer 注册上去
        let counts: Record<string, number> = {};
        const started = Date.now();
        while (Date.now() - started < 15_000) {
          counts = await rabbit.consumerCounts();
          if (counts['fcloud.tasks'] === 1 && counts['fcloud.render'] === 1) break;
          await new Promise((r) => setTimeout(r, 500));
        }
        expect(counts['fcloud.tasks'], `第 ${round} 次重启后 tasks consumers：${JSON.stringify(counts)}`).toBe(1);
        expect(counts['fcloud.render'], `第 ${round} 次重启后 render consumers：${JSON.stringify(counts)}`).toBe(1);

        // ---------- 断言：新任务能被消费 ----------
        const taskId = `round${round}-${Date.now()}`.padEnd(26, '0').slice(0, 26);
        const message: TaskMessage = { v: 1, taskId, type: 'site', attempt: 1 };
        await queue!.publishTask(message);

        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline && !received.some((m) => m.taskId === taskId)) {
          await new Promise((r) => setTimeout(r, 200));
        }
        expect(
          received.some((m) => m.taskId === taskId),
          `第 ${round} 次重启后投递的任务没被消费（收到 ${received.length} 条）`,
        ).toBe(true);

        // 第二次重启要「在第一次恢复成功后 1 秒内」发生 —— 循环直接进入下一轮即可，
        // 每轮末尾已经确认了恢复，下一轮开头立刻 restart（issue #101 要求的 flapping 场景）。
      }

      // 两次重启后累计收到两条任务
      expect(received).toHaveLength(2);
    } finally {
      await queue?.close().catch(() => undefined);
    }
  }, 300_000);
});
