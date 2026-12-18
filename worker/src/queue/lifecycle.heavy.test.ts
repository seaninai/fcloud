// 漏洞 1 / 3（2026-12）在 lifecycle 上的接线测试。
//
// 漏洞 1：拿不到重活令牌（HeavyBusyError）→ 存检查点 → 带 resume 进 retry → attempt +1；
//        超重试上限写 failed，文案「服务器繁忙，已保存进度，稍后自动重试」。
// 漏洞 3：干到一半令牌被收回（HeavyAbortedError）→ 已经是「这一步被中止」，
//        不能整条任务判 failed，也不能当成基础设施错误重排整个任务。
import { describe, expect, it } from 'vitest';
import type { Sandbox, SandboxCreateOptions } from '@fcloud/shared';
import type { Db, TaskRow } from '../db/mysql.js';
import type { RedisClient } from '../db/redis.js';
import type { ObjectStore } from '../storage/s3.js';
import type { Delivery, QueueClient } from './rabbit.js';
import { createLifecycle, HEAVY_BUSY_TEXT, HEAVY_ABORTED_TEXT, type LifecycleDeps } from './lifecycle.js';
import { HeavyAbortedError, HeavyBusyError } from './heavy-token.js';
import { TEST_CAPACITY } from '../test-support/fakes.js';
import type { LLMClient } from '../llm/types.js';

const TASK_ID = 'task-heavy';

const makeTask = (over: Partial<TaskRow> = {}): TaskRow => ({
  id: TASK_ID,
  conversationId: 'conv-1',
  userId: 1,
  type: 'site',
  status: 'queued',
  prompt: '做一个番茄钟网页',
  url: null,
  error: null,
  handoff: null,
  attempt: 1,
  tokensIn: 0,
  tokensOut: 0,
  ...over,
});

function fakeDb(row: TaskRow) {
  const state = { status: row.status as string, attempt: row.attempt };
  const calls = {
    finished: [] as Array<{ status: string; error?: string | null }>,
    requeued: 0,
  };
  const db = {
    async getTask() {
      return { ...row, attempt: state.attempt, status: state.status as TaskRow['status'] };
    },
    async isTerminal() {
      return ['done', 'failed', 'canceled'].includes(state.status);
    },
    async markRunning() {
      state.status = 'running';
      return true;
    },
    async markVerifying() {
      state.status = 'verifying';
    },
    async requeueTask() {
      calls.requeued += 1;
      state.status = 'queued';
    },
    async finishTask(o: { status: string; error?: string | null }) {
      calls.finished.push({ status: o.status, error: o.error ?? null });
      state.status = o.status;
    },
    async heartbeat() {},
    async isHeartbeatFresh() {
      return false;
    },
    async getHistory() {
      return [];
    },
    async insertMessage() {},
    async insertArtifact() {},
    async touchConversation() {},
    async ping() {},
    async close() {},
    async insertTaskOp() {},
  } satisfies Partial<Record<keyof Db, unknown>>;
  return { db: db as unknown as Db, state, calls };
}

function fakeRedis() {
  const events: Array<{ kind: string; data: unknown }> = [];
  const redis = {
    async publishProgress(e: { kind: string; data: unknown }) {
      events.push({ kind: e.kind, data: e.data });
    },
    async isCanceled() {
      return false;
    },
    async decrRunning() {},
    async addTokens() {
      return 0;
    },
    async getTokens() {
      return 0;
    },
    async ping() {},
    async close() {},
  } as unknown as RedisClient;
  return { redis, events };
}

function fakeStore(order: string[]) {
  const store: ObjectStore = {
    async uploadDir() {
      return [];
    },
    async get() {
      return null;
    },
    async put() {},
    async uploadSourceArchive() {
      order.push('checkpoint');
      return { key: 'src/conv-1.tar.gz', size: 1 };
    },
    async restoreSourceArchive() {
      return false;
    },
    close() {},
  };
  return store;
}

/** 每次 exec 都抛同一类错误（模拟 withOp 里的令牌问题）。 */
function throwingSandbox(error: Error): Sandbox {
  return {
    id: 'sbx-1',
    async exec() {
      throw error;
    },
    async writeFile() {},
    async readFile() {
      throw new Error('ENOENT');
    },
    async putArchive() {},
    async getArchive() {
      return new Uint8Array();
    },
    async destroy() {},
    async sampleUsage() {
      return { cpuUseMicros: null, memPeakBytes: null };
    },
  } as unknown as Sandbox;
}

/** 写一个产物文件就完成的 LLM（配合 throwingSandbox 时用不到）。 */
function noopLLM(): LLMClient {
  return { async complete() {
    return { content: 'x', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 }, finishReason: 'stop' as const } as never;
  } };
}

function delivery(attempt: number, opts: { redelivered?: boolean } = {}) {
  let acked = 0;
  const d: Delivery = {
    message: { v: 1, taskId: TASK_ID, type: 'site', attempt },
    raw: {} as Delivery['raw'],
    redelivered: opts.redelivered === true,
    ack: () => {
      acked += 1;
    },
    isChannelOpen: () => true,
  };
  return { d, acks: () => acked };
}

function setup(o: { row?: TaskRow; sandbox?: Sandbox } = {}) {
  const order: string[] = [];
  const { db, state, calls } = fakeDb(makeTask(o.row));
  const { redis, events } = fakeRedis();
  const published: Array<Record<string, unknown>> = [];
  const queue = {
    async assertQueues() {},
    async consume() {},
    async cancelConsumers() {},
    async publishRetry(message: Record<string, unknown>) {
      published.push(message);
    },
    async publishTask() {},
    async queueDepth() {
      return 0;
    },
    onDisconnect() {},
    async close() {},
  } as unknown as QueueClient;
  const createSandbox = async (_o: SandboxCreateOptions) => o.sandbox ?? throwingSandbox(new Error('unused'));
  const deps: LifecycleDeps = {
    db,
    redis,
    store: fakeStore(order),
    driver: { create: createSandbox },
    queue,
    llm: noopLLM(),
    filesBaseUrl: 'http://127.0.0.1:8088/p',
    capacity: TEST_CAPACITY,
    agent: { maxTurns: 5, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
  };
  return { lifecycle: createLifecycle(deps), state, calls, published, events, order };
}

describe('漏洞 1：HeavyBusyError → 存检查点 + 带 resume 进 retry', () => {
  it('第 1 次：重排 + resume + attempt 2，文案是「服务器繁忙，已保存进度」', async () => {
    const err = new HeavyBusyError({ kind: 'render_video', waitedMs: 600_000, queued: 2 });
    const { lifecycle, published, calls, order, events } = setup({
      sandbox: throwingSandbox(err),
      row: { type: 'video' } as TaskRow,
    });
    const { d, acks } = delivery(1);
    const result = await lifecycle.handle(d);

    expect(result).toMatchObject({ outcome: 'retry', reason: 'heavy-busy' });
    expect(acks()).toBe(1);
    // 带 resume（新沙箱从检查点恢复后接着做）
    expect(published[0]).toMatchObject({ attempt: 2, resume: true });
    // 存了检查点（顺序在重排之前）
    expect(order).toContain('checkpoint');
    // 没写 failed
    expect(calls.finished).toHaveLength(0);
    // 给用户看的是那句话
    expect(events.some((e) => e.kind === 'step' && String((e.data as { title?: string }).title ?? '').includes(HEAVY_BUSY_TEXT))).toBe(true);
  });

  it('第 3 次（attempt 到上限）：写 failed，错误文案是那句话，不再重排', async () => {
    const err = new HeavyBusyError({ kind: 'verify_browser', waitedMs: 600_000, queued: 0 });
    const { lifecycle, published, calls } = setup({ sandbox: throwingSandbox(err), row: { attempt: 3 } as TaskRow });
    const { d, acks } = delivery(3);
    const result = await lifecycle.handle(d);

    expect(result).toMatchObject({ outcome: 'failed', reason: 'heavy-busy' });
    expect(acks()).toBe(1);
    expect(published).toHaveLength(0);
    expect(calls.finished).toHaveLength(1);
    expect(calls.finished[0]!.status).toBe('failed');
    expect(calls.finished[0]!.error).toBe(HEAVY_BUSY_TEXT);
  });
});

describe('漏洞 3：HeavyAbortedError 是「这一步被中止」，不是整条任务失败', () => {
  it('不会写 failed 也不会重排整条任务（交给 agent 的普通错误路径）', async () => {
    const err = new HeavyAbortedError();
    const { lifecycle, published, calls, events } = setup({ sandbox: throwingSandbox(err) });
    const { d, acks } = delivery(1);
    // 注意：这个用例里 exec 直接抛，所以错误会从 runAgent 冒出来 →
    // lifecycle 的 HeavyAbortedError 分支会记日志后原样抛出。
    const outcome = await lifecycle.handle(d).catch((e: unknown) => e);

    // 关键：既没有写 failed，也没有发 retry（重排整条任务是错的）
    expect(calls.finished).toHaveLength(0);
    expect(published).toHaveLength(0);
    expect(events.some((e) => e.kind === 'log' && String((e.data as { text?: string }).text ?? '').includes(HEAVY_ABORTED_TEXT))).toBe(true);
    expect(outcome).toBeInstanceOf(HeavyAbortedError);
  });

  it('**不能 ack**：抛出去之后消息要留给 broker 重投（skipAck = true）', async () => {
    // 以前这里漏了 skipAck，finally 先 ack、外层 rabbit.ts 又 nack —— 一条消息被确认两次，
    // 轻则 nack 抛错（channel 已经确认过了），重则任务从此不再重投、卡死在 running。
    const err = new HeavyAbortedError();
    const { lifecycle } = setup({ sandbox: throwingSandbox(err) });
    const { d, acks } = delivery(1);
    await lifecycle.handle(d).catch(() => undefined);
    expect(acks()).toBe(0);
  });
});
