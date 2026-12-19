// 崩溃重投的尝试次数上限（2026-12-06 崩溃实验）。
//
// 缺口：worker 被 SIGKILL → broker 重投（redelivered=true）→ 新 worker 接管重做，
// 这条路径不走 `attempt < MAX_TASK_ATTEMPTS`，于是 attempt 一直是 1，
// 反复崩就无限重跑、无限烧 token。
//
// 修法：接管时 attempt + 1（Db.markRunning 的 bumpOnTakeover），超过上限判 failed。
//
// 这个文件用内存假实现（不碰 MySQL / RabbitMQ / Docker），CI 里跑。
import { describe, expect, it, vi } from 'vitest';
import type { Sandbox, SandboxCreateOptions } from '@fcloud/shared';
import { MAX_TASK_ATTEMPTS } from '@fcloud/shared';
import type { Db, TaskRow } from '../db/mysql.js';
import type { RedisClient } from '../db/redis.js';
import type { ObjectStore } from '../storage/s3.js';
import type { Delivery, QueueClient } from './rabbit.js';
import {
  REDELIVERY_EXCEEDED_TEXT,
  createLifecycle,
  takeoverExceedsAttempts,
  type LifecycleDeps,
} from './lifecycle.js';
import { TEST_CAPACITY } from '../test-support/fakes.js';
import type { LLMClient } from '../llm/types.js';

const makeTask = (over: Partial<TaskRow> = {}): TaskRow => ({
  id: 'task-1',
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

/**
 * 假 db：**真的模拟** markRunning 的 attempt 语义（GREATEST + bumpOnTakeover），
 * 这样「多次重投 → attempt 递增」能在纯单测里验证，而不是只信 SQL 字符串。
 */
function fakeDb(row: TaskRow) {
  const state = { attempt: row.attempt, status: row.status as string };
  const calls = {
    finished: [] as Array<{ status: string; error?: string | null }>,
    markRunningOpts: [] as Array<{ allowTakeover?: boolean; attempt?: number; bumpOnTakeover?: boolean }>,
  };
  const db = {
    async getTask() {
      return { ...row, attempt: state.attempt, status: state.status as TaskRow['status'] };
    },
    async isTerminal() {
      return state.status === 'done' || state.status === 'failed' || state.status === 'canceled';
    },
    async markRunning(_taskId: string, opts?: { allowTakeover?: boolean; attempt?: number; bumpOnTakeover?: boolean }) {
      calls.markRunningOpts.push(opts ?? {});
      if (state.status !== 'queued' && !opts?.allowTakeover) return false;
      // 与 SQL 同语义：GREATEST(attempt, ?) [+ 1 if bump]
      const incoming = opts?.attempt ?? state.attempt;
      state.attempt = Math.max(state.attempt, incoming) + (opts?.bumpOnTakeover === true ? 1 : 0);
      state.status = 'running';
      return true;
    },
    async markVerifying() {
      state.status = 'verifying';
    },
    async requeueTask() {
      state.status = 'queued';
    },
    async finishTask(opts: { status: string; error?: string | null }) {
      calls.finished.push({ status: opts.status, error: opts.error ?? null });
      state.status = opts.status;
    },
    async getHistory() {
      return [];
    },
    async insertMessage() {},
    async insertArtifact() {},
    async touchConversation() {},
    async ping() {},
    async close() {},
  } as unknown as Db;
  return { db, state, calls };
}

function fakeRedis(): { redis: RedisClient; events: Array<{ kind: string; data: unknown }> } {
  const events: Array<{ kind: string; data: unknown }> = [];
  const redis = {
    async publishProgress(e: { kind: string; data: unknown }) {
      events.push({ kind: e.kind, data: e.data });
    },
    async isCanceled() {
      return false;
    },
    async setCanceled() {},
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

const fakeStore: ObjectStore = {
  async uploadDir() {
    return [];
  },
  async get() {
    return null;
  },
  async put() {},
  async uploadSourceArchive() {
    return { key: 'src/conv-1.tar.gz', size: 1 };
  },
  async restoreSourceArchive() {
    return false;
  },
  close() {},
};

function fakeSandbox(): Sandbox {
  return {
    id: 'sbx-1',
    async exec() {
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 };
    },
    async writeFile() {},
    async readFile() {
      return new Uint8Array();
    },
    async putArchive() {},
    async getArchive() {
      return new Uint8Array();
    },
    async destroy() {},
  } as unknown as Sandbox;
}

/** 永远抛错的 LLM：让任务每次执行都失败（用来配合重投）。 */
const failingLLM: LLMClient = {
  async complete() {
    throw new Error('模拟 LLM 网关 502');
  },
};

function delivery(
  attempt: number,
  redelivered: boolean,
  headers?: Record<string, unknown>,
): { d: Delivery; acks: () => number } {
  let acked = 0;
  return {
    d: {
      message: { v: 1, taskId: 'task-1', type: 'site', attempt },
      raw: (headers ? { properties: { headers } } : {}) as Delivery['raw'],
      redelivered,
      ack: () => {
        acked += 1;
      },
    },
    acks: () => acked,
  };
}

function setup(initialAttempt = 1) {
  const { db, state, calls } = fakeDb(makeTask({ attempt: initialAttempt }));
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
  const createSandbox = vi.fn(async (_o: SandboxCreateOptions) => fakeSandbox());
  const deps: LifecycleDeps = {
    db,
    redis,
    store: fakeStore,
    driver: { create: createSandbox },
    queue,
    llm: failingLLM,
    filesBaseUrl: 'http://127.0.0.1:8088/p',
    capacity: TEST_CAPACITY,
    agent: { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
  };
  return { lifecycle: createLifecycle(deps), state, calls, published, events, createSandbox };
}

describe('takeoverExceedsAttempts（上限判定）', () => {
  it('attempt 1/2/3 都还能跑，4 才停（MAX_TASK_ATTEMPTS=3）', () => {
    expect(takeoverExceedsAttempts(1)).toBe(false);
    expect(takeoverExceedsAttempts(2)).toBe(false);
    expect(takeoverExceedsAttempts(3)).toBe(false);
    expect(takeoverExceedsAttempts(4)).toBe(true);
    expect(MAX_TASK_ATTEMPTS).toBe(3);
  });
});

describe('redelivered 接管要计入尝试次数（崩溃实验的缺口）', () => {
  it('第一次重投就把 attempt 从 1 推到 2（而不是留在 1）', async () => {
    const { lifecycle, state, calls } = setup(1);
    const { d } = delivery(1, true);

    const result = await lifecycle.handle(d);

    expect(state.attempt).toBe(2);
    // markRunning 收到了 bumpOnTakeover
    expect(calls.markRunningOpts[0]).toMatchObject({ allowTakeover: true, bumpOnTakeover: true, attempt: 1 });
    // 第 2 次执行失败：2 < 3 还会重试
    expect(result.outcome).toBe('retry');
  });

  it('普通投递（非重投）不 bump —— 一次业务重试只吃一次额度', async () => {
    const { lifecycle, state, calls } = setup(1);
    const { d } = delivery(1, false);

    await lifecycle.handle(d);

    expect(state.attempt).toBe(1); // GREATEST(1,1)，没有 +1
    expect(calls.markRunningOpts[0]).toMatchObject({ allowTakeover: false, attempt: 1 });
    expect(calls.markRunningOpts[0]?.bumpOnTakeover).toBeUndefined();
  });

  it('连续的 redelivered：每次接管都推进，第 3 次接管超限判 failed 且不跑 agent', async () => {
    const { lifecycle, state, calls, createSandbox } = setup(1);
    // 模拟真实崩溃循环：消息 attempt 一直是 1（broker 原样重投），worker 每次接管都 +1。
    //   接管①1→2：跑，失败 → retry（requeue）
    //   接管②2→3：跑，失败 → retry（requeue）
    //   接管③3→4：超限 → failed，不再建沙箱
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { d, acks } = delivery(1, true);
      const result = await lifecycle.handle(d);
      outcomes.push(result.outcome);
      expect(acks()).toBe(1); // 每条都要 ack（否则 broker 又会重投）
    }

    expect(state.attempt).toBe(4);
    const finished = calls.finished.filter((f) => f.status === 'failed');
    expect(finished).toHaveLength(1);
    expect(finished[0]!.error).toBe(REDELIVERY_EXCEEDED_TEXT);
    expect(outcomes).toEqual(['retry', 'retry', 'failed']);

    // 三次接管里只有前两次真的建了沙箱：第三次超限，一次都没建
    expect(createSandbox).toHaveBeenCalledTimes(2);

    // 第 4 次重投：任务已是终态 → 幂等跳过（不再推进 attempt）
    const { d: d4, acks: acks4 } = delivery(1, true);
    const r4 = await lifecycle.handle(d4);
    expect(r4).toEqual({ outcome: 'skipped', reason: 'terminal' });
    expect(acks4()).toBe(1);
    expect(state.attempt).toBe(4);
  });

  it('超限时给的是人话，且原始细节只进日志', async () => {
    // 直接把库里的 attempt 造到「接管后必然超限」：attempt=3，接管 +1 = 4
    const { lifecycle, calls, events } = setup(3);
    const { d } = delivery(1, true);

    const result = await lifecycle.handle(d);

    expect(result).toEqual({ outcome: 'failed', reason: 'redelivery-exceeded' });
    expect(calls.finished[0]).toMatchObject({ status: 'failed', error: REDELIVERY_EXCEEDED_TEXT });
    // 人话里不该出现内部字段名
    expect(REDELIVERY_EXCEEDED_TEXT).not.toMatch(/attempt|redeliver/i);
    // 进度事件里有 error + done
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain('error');
    expect(kinds).toContain('done');
  });

  it('超限后不再建沙箱、不再跑 agent（不烧 token）', async () => {
    // 库里的 attempt=3，重投接管 +1 = 4 > 3 → 直接 failed
    const { lifecycle, calls, createSandbox } = setup(3);
    const { d, acks } = delivery(1, true);

    await lifecycle.handle(d);

    // 只写了一行终态
    expect(calls.finished).toHaveLength(1);
    // **一次沙箱都没建**：这是「不烧 token」的关键 —— 没有沙箱就没有 agent
    expect(createSandbox).not.toHaveBeenCalled();
    // 仍然 ack（否则 broker 会无限重投同一条消息）
    expect(acks()).toBe(1);
  });

  it('3.27.1：lease-fresh 从 fcloud.retry 死信回来时 redelivered=false，仍须识别为接管并重跑（不能 skipped/not-queued 丢单）', async () => {
    const { lifecycle, state, createSandbox } = setup(1);
    state.status = 'running';
    const { d } = delivery(1, false, { 'x-retry-reason': 'lease-fresh' });

    const result = await lifecycle.handle(d);

    // 不再被误判成 skipped/not-queued：心跳过期后按接管推进 attempt 并真正建沙箱执行
    expect(result.outcome).toBe('retry');
    expect(state.attempt).toBe(2);
    expect(createSandbox).toHaveBeenCalledTimes(1);
  });

  it('普通投递（redelivered=false 且无 lease-fresh 头）遇到 running 仍跳过，不影响防重语义', async () => {
    const { lifecycle, state, createSandbox } = setup(1);
    state.status = 'running';
    const { d, acks } = delivery(1, false);

    const result = await lifecycle.handle(d);

    expect(result).toEqual({ outcome: 'skipped', reason: 'not-queued' });
    expect(acks()).toBe(1);
    expect(state.attempt).toBe(1);
    expect(createSandbox).not.toHaveBeenCalled();
  });
});
