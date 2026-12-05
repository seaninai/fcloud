// issue #32 路径 3：运行中取消。
// 任务 running 时写 Redis cancel:<taskId>=1，worker 下一轮检查后停止，状态写 canceled，
// 沙箱被销毁，消息 ack，不重试。
// 注意现有的「取消」用例是“开始前就已经有 cancel 标记”；这里测的是**跑到一半才取消**。
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { ulid } from 'ulid';
import { createLifecycle } from './lifecycle.js';
import { TEST_CAPACITY } from '../test-support/fakes.js';
import {
  setupHarness,
  insertTask,
  taskStatus,
  fakeDelivery,
  scriptedLLM,
  toolCall,
  type Harness,
} from './e2e-harness.js';
import type { LLMClient } from '../llm/types.js';

const runnable = process.env.QUEUE_INT_TEST === '1';

describe.runIf(runnable)('issue #32 / 运行中取消（真 MySQL / Redis / S3 / Docker）', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setupHarness();
  }, 60_000);
  afterAll(async () => {
    await h?.close();
  }, 60_000);

  const baseQueue = {
    assertQueues: async () => {},
    consume: async () => {},
    cancelConsumers: async () => {},
    publishRetry: async () => {},
    publishTask: async () => {},
    queueDepth: async () => 0,
    onDisconnect: () => {},
    isConsuming: () => ({ ok: true }),
    close: async () => {},
  };

  it('任务 running 到第 2 轮时用户取消：写 canceled、沙箱销毁、ack、不重试', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(h.conn, { taskId, prompt: '做一个番茄钟' });

    let published = 0;
    let acked = 0;
    const retries: Array<Record<string, unknown>> = [];

    // 脚本：第 1 轮写文件（任务此时真的在 running），第 2 轮调用时把 cancel 标记写进 Redis，
    // 让 agent 的下一轮检查点看到它 —— 这就是「运行中取消」的真实时序。
    let calls = 0;
    const llm: LLMClient = {
      async complete() {
        calls += 1;
        if (calls === 2) {
          // 第二轮：任务已经在 running，此刻用户取消
          await h.redis.setCanceled(taskId, 60);
        }
        return {
          content: '',
          toolCalls: [toolCall(`r${calls}`, 'write_file', { path: '/workspace/dist/index.html', content: `<h1>${calls}</h1>` })],
          usage: { promptTokens: 60, completionTokens: 10 },
          finishReason: 'tool_calls' as const,
        };
      },
    };

    const lc = createLifecycle({
      db: h.db,
      redis: h.redis,
      store: h.store,
      driver: h.driver,
      queue: {
        ...baseQueue,
        publishRetry: async (m) => {
          retries.push(m as unknown as Record<string, unknown>);
          published += 1;
        },
      },
      llm,
      filesBaseUrl: 'http://127.0.0.1:8088/p',
      capacity: TEST_CAPACITY,
      agent: { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    });

    const d = fakeDelivery(taskId);
    const origAck = d.delivery.ack;
    d.delivery.ack = () => {
      acked += 1;
      origAck();
    };

    const result = await lc.handle(d.delivery);

    expect(result.outcome, `outcome=${result.outcome} reason=${result.reason ?? '-'}`).toBe('canceled');

    // 状态是 canceled（不是 done / failed）
    const row = await taskStatus(h.conn, taskId);
    expect(row?.status).toBe('canceled');
    expect(row?.url).toBeNull();

    // 消息被 ack，且没有投 retry
    expect(acked).toBe(1);
    expect(published).toBe(0);
    expect(d.calls).toEqual(['ack']);

    // 沙箱被销毁（容器不残留）
    expect(await h.driver.countContainers()).toBe(0);

    // assistant 消息写了 task_result + canceled
    const [msgs] = await h.conn.query<import('mysql2/promise').RowDataPacket[]>(
      "SELECT content FROM messages WHERE task_id = ? AND role = 'assistant'",
      [taskId],
    );
    expect(msgs).toHaveLength(1);
    const content = typeof msgs[0]!.content === 'string' ? JSON.parse(msgs[0]!.content) : msgs[0]!.content;
    expect(content).toMatchObject({ type: 'task_result', status: 'canceled' });

    // 进度日志最后一条是 done: canceled
    const raw = new (await import('ioredis')).Redis('redis://127.0.0.1:6379');
    const log = await raw.lrange(`progress-log:${taskId}`, 0, -1);
    await raw.quit();
    const kinds = log.map((l) => (JSON.parse(l) as { kind: string }).kind);
    expect(kinds).toContain('done');
    expect(JSON.parse(log.at(-1)!).data).toMatchObject({ status: 'canceled', url: null });
  }, 240_000);

  it('取消后不会重试：cancel 分支不调用 requeue，也不改回 queued', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(h.conn, { taskId, prompt: 'p' });
    // 任务运行中用户取消。running 由 markRunning 自己置（这里不要把行预置成 running：
    // 非 redelivered 的投递只能抢 queued，预置成 running 会被幂等逻辑跳过，那是正确行为）。
    await h.redis.setCanceled(taskId, 60);

    let requeued = 0;
    const lc = createLifecycle({
      db: {
        ...h.db,
        requeueTask: async (id: string) => {
          requeued += 1;
          await h.db.requeueTask(id);
        },
      },
      redis: h.redis,
      store: h.store,
      driver: h.driver,
      queue: baseQueue,
      llm: scriptedLLM([
        () => ({
          content: '',
          toolCalls: [toolCall('k1', 'write_file', { path: '/workspace/dist/index.html', content: '<h1>k</h1>' })],
          usage: { promptTokens: 20, completionTokens: 8 },
          finishReason: 'tool_calls',
        }),
        () => ({ content: '', toolCalls: [], usage: { promptTokens: 20, completionTokens: 5 }, finishReason: 'stop' }),
      ]),
      filesBaseUrl: 'http://127.0.0.1:8088/p',
      capacity: TEST_CAPACITY,
      agent: { maxTurns: 5, maxTokens: 10_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    });

    const d = fakeDelivery(taskId);
    const result = await lc.handle(d.delivery);

    expect(result.outcome).toBe('canceled');
    expect(requeued).toBe(0);
    expect((await taskStatus(h.conn, taskId))?.status).toBe('canceled');
    expect(d.calls).toEqual(['ack']);
  }, 240_000);
});
