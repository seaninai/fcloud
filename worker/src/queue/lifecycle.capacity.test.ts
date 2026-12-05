// issue #109 的核心验收：沙箱满时任务**原地等**，先来先做（A、B、C）。
//
// 全部用内存假实现（db / redis / store / driver / llm），CI 里跑；真 RabbitMQ 的重投另见
// queue/capacity.redelivery.int.test.ts。
//
// 这里模拟的是线上的真实并发形态：prefetch=3 把 A、B、C 一起领进来，沙箱只能跑 1 个
// （render 任务占满配额时普通任务就是这样），A 先建到沙箱执行，B、C 建沙箱时被配额拒绝。
// 旧行为：B、C 各自 requeue + publishRetry + ack，消息回队尾，C 可能比 B 先执行。
// 新行为：B、C 不 ack，在原地按 5s→30s 退避等；A 释放后 B 拿到、再之后 C。
import { describe, expect, it } from 'vitest';
import { SandboxCapacityError, type Sandbox } from '@fcloud/shared';
import type { Db, TaskRow } from '../db/mysql.js';
import type { RedisClient } from '../db/redis.js';
import type { ObjectStore } from '../storage/s3.js';
import type { Delivery, QueueClient } from './rabbit.js';
import { createLifecycle, type LifecycleDeps } from './lifecycle.js';
import { CAPACITY_WAITING_TEXT, type CapacityWaitConfig } from './capacity.js';
import { createFakeSandbox } from '../test-support/fakes.js';
import type { LLMClient, LLMRequest, LLMResult } from '../llm/types.js';

const TERMINAL = new Set(['done', 'failed', 'canceled']);

function makeTask(id: string, prompt: string): TaskRow {
  return {
    id,
    conversationId: `conv-${id}`,
    userId: 1,
    type: 'site',
    status: 'queued',
    prompt,
    url: null,
    error: null,
    handoff: null,
    attempt: 1,
    tokensIn: 0,
    tokensOut: 0,
  };
}

/** 记录一条状态轨迹，断言「等容量期间确实是 queued」。 */
interface Trace {
  taskId: string;
  call: 'running' | 'queued' | 'finish';
  /** 记录时的库状态（requeue 之后必须是 queued / started_at 为空，queue-position 才认）。 */
  status: string;
  startedAt: string | null;
}

/**
 * 一个最小的「世界」：三张任务行 + 有容量上限的驱动 + 按任务记序的假模型。
 * 容量释放靠沙箱 destroy（lifecycle 的 finally 一定会调）。
 */
function setup(opts: { capacity: number; maxWaitMs?: number; capacityWait?: CapacityWaitConfig } = { capacity: 1 }) {
  const ids = ['01A', '02B', '03C'] as const;
  const rows = new Map<string, TaskRow>(ids.map((id) => [id, makeTask(id, `任务${id.at(-1)}：做一个页面`)]));
  /** 与 tasks.started_at 对应：requeue 会清空（queue-position 的 ETA 与状态都依赖它）。 */
  const startedAt = new Map<string, string | null>(ids.map((id) => [id, null]));
  const traces: Trace[] = [];
  const finished: Array<{ taskId: string; status: string }> = [];
  const events: Array<{ taskId: string; kind: string; title?: string }> = [];
  const published: string[] = [];
  const acks = new Map<string, number>();
  const canceled = new Set<string>();
  const execution: string[] = [];
  let active = 0;

  const db = {
    async getTask(id: string) {
      return rows.get(id) ?? null;
    },
    async isTerminal(id: string) {
      return TERMINAL.has(rows.get(id)?.status ?? '');
    },
    async markRunning(id: string, o?: { allowTakeover?: boolean }) {
      const row = rows.get(id);
      if (!row) return false;
      const claimable = row.status === 'queued' || (o?.allowTakeover === true && row.status === 'running');
      if (!claimable) return false;
      row.status = 'running';
      startedAt.set(id, new Date().toISOString());
      traces.push({ taskId: id, call: 'running', status: row.status, startedAt: startedAt.get(id) ?? null });
      return true;
    },
    async markVerifying(id: string) {
      const row = rows.get(id);
      if (row?.status === 'running') row.status = 'verifying';
    },
    async requeueTask(id: string) {
      const row = rows.get(id);
      if (!row || TERMINAL.has(row.status)) return;
      row.status = 'queued';
      startedAt.set(id, null);
      traces.push({ taskId: id, call: 'queued', status: row.status, startedAt: null });
    },
    async finishTask(o: { taskId: string; status: string }) {
      const row = rows.get(o.taskId);
      if (!row) return;
      row.status = o.status as TaskRow['status'];
      traces.push({ taskId: o.taskId, call: 'finish', status: row.status, startedAt: startedAt.get(o.taskId) ?? null });
      finished.push({ taskId: o.taskId, status: o.status });
    },
    async getHistory() {
      return [];
    },
    async insertMessage() {},
    async insertArtifact() {},
    async touchConversation() {},
    async getUserProfileInputs() {
      return null;
    },
    async ping() {},
    async close() {},
  } as unknown as Db;

  const redis = {
    async publishProgress(e: { taskId: string; kind: string; data: { title?: string } }) {
      events.push({ taskId: e.taskId, kind: e.kind, ...(e.data.title ? { title: e.data.title } : {}) });
    },
    async isCanceled(id: string) {
      return canceled.has(id);
    },
    async decrRunning() {},
    async addTokens() {
      return 0;
    },
    async addTokensForUser() {
      return 0;
    },
    async getTokensForUser() {
      return 0;
    },
    async getTokens() {
      return 0;
    },
    async setCanceled() {},
    async ping() {},
    async close() {},
  } as unknown as RedisClient;

  const store: ObjectStore = {
    async uploadDir() {
      return [];
    },
    async get() {
      return null;
    },
    async put() {},
    async uploadSourceArchive() {
      return { key: 'src/conv.tar.gz', size: 1 };
    },
    async restoreSourceArchive() {
      return false;
    },
    close() {},
  };

  /** 有容量上限的驱动：满了抛 SandboxCapacityError，沙箱销毁后释放。 */
  const driver = {
    async create({ taskId }: { taskId: string }): Promise<Sandbox> {
      if (active >= opts.capacity) {
        throw new SandboxCapacityError(`沙箱容量已满（${active}/${opts.capacity}）`);
      }
      active += 1;
      const sandbox = createFakeSandbox({ 'dist/index.html': '<h1>ok</h1>' });
      // 验收脚本回放一份「两个宽度都通过」的结果，让任务直接 done（不牵扯真浏览器）
      sandbox.exec = async (cmd: string) => {
        if (cmd.startsWith('node ')) {
          const result = {
            viewports: [
              { name: 'desktop', width: 1440, height: 900, consoleErrors: [], failedRequests: [], overflowPx: 0 },
              { name: 'mobile', width: 390, height: 844, consoleErrors: [], failedRequests: [], overflowPx: 0 },
            ],
            links: { ok: true, broken: [] },
          };
          return { exitCode: 0, stdout: `VERIFY_RESULT ${JSON.stringify(result)}\n`, stderr: '', durationMs: 0 };
        }
        if (cmd.includes('find . -type f')) return { exitCode: 0, stdout: 'index.html\n', stderr: '', durationMs: 0 };
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 };
      };
      const destroy = sandbox.destroy.bind(sandbox);
      sandbox.destroy = async () => {
        active -= 1;
        await destroy();
      };
      return sandbox;
    },
  };

  /** 记录「真正开始跑 agent」的顺序；每个任务第一次调模型时记一次。 */
  const seen = new Set<string>();
  const callsPerTask = new Map<string, number>();
  const llm: LLMClient = {
    async complete(req: LLMRequest): Promise<LLMResult> {
      const text = req.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
      const tag = /任务([ABC])/.exec(text)?.[1] ?? '?';
      if (!seen.has(tag)) {
        seen.add(tag);
        execution.push(tag);
      }
      const n = (callsPerTask.get(tag) ?? 0) + 1;
      callsPerTask.set(tag, n);
      const usage = { promptTokens: 1, completionTokens: 1 };
      if (n === 1) {
        return {
          content: '',
          toolCalls: [{
            id: `call-${tag}`,
            type: 'function',
            function: { name: 'write_file', arguments: JSON.stringify({ path: 'dist/index.html', content: `<h1>${tag}</h1>` }) },
          }],
          usage,
          finishReason: 'tool_calls',
        };
      }
      return { content: `完成 ${tag}`, toolCalls: [], usage, finishReason: 'stop' };
    },
  };

  const queue = {
    async assertQueues() {},
    async consume() {},
    async cancelConsumers() {},
    async publishRetry(m: { taskId: string }) {
      published.push(m.taskId);
    },
    async publishTask() {},
    async queueDepth() {
      return 0;
    },
    onDisconnect() {},
    async close() {},
  } as unknown as QueueClient;

  let spins = 0;
  const capacity: CapacityWaitConfig = opts.capacityWait ?? {
    baseDelayMs: 5_000,
    maxDelayMs: 30_000,
    maxWaitMs: opts.maxWaitMs ?? 5 * 60_000,
    // 只让出事件循环，不真的睡：A 的微任务能推进；时间轴用真实时钟（测试跑不到上限）
    sleep: async () => {
      spins += 1;
      if (spins > 5_000) throw new Error('等待循环没有收敛（可能死循环了）');
      await new Promise((r) => setTimeout(r, 1));
    },
    now: () => Date.now(),
  };

  const deps: LifecycleDeps = {
    db,
    redis,
    store,
    driver,
    queue,
    llm,
    filesBaseUrl: 'http://127.0.0.1:8088/p',
    capacity,
    agent: { maxTurns: 4, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
  };
  const lifecycle = createLifecycle(deps);

  const deliveryFor = (id: string): Delivery => ({
    message: { v: 1, taskId: id, type: 'site', attempt: 1 },
    raw: {} as Delivery['raw'],
    redelivered: false,
    ack: () => {
      acks.set(id, (acks.get(id) ?? 0) + 1);
    },
  });

  return { lifecycle, deliveryFor, rows, traces, finished, events, published, acks, canceled, execution };
}

describe('issue #109：容量满时 A、B、C 原地等，释放后按提交顺序执行', () => {
  it('三个任务同时被领走、沙箱只能跑 1 个 → 执行顺序 A、B、C', async () => {
    const w = setup({ capacity: 1 });

    // prefetch=3：三个 handler 同时开始（与线上一样，不是排队依次调用）
    const results = await Promise.all([
      w.lifecycle.handle(w.deliveryFor('01A')),
      w.lifecycle.handle(w.deliveryFor('02B')),
      w.lifecycle.handle(w.deliveryFor('03C')),
    ]);

    expect(results.map((r) => r.outcome)).toEqual(['done', 'done', 'done']);
    // 核心断言：先来先做
    expect(w.execution).toEqual(['A', 'B', 'C']);
    // 三个都真的写完了终态、各 ack 一次
    expect(w.finished.map((f) => f.taskId)).toEqual(['01A', '02B', '03C']);
    expect([...w.acks.entries()]).toEqual([['01A', 1], ['02B', 1], ['03C', 1]]);
    // 全程不经过 retry 队列（旧行为会发 2 条：B、C 各一条到队尾）
    expect(w.published).toEqual([]);
  });

  it('等容量的任务在库里是 queued（/api/tasks/:id/queue 才能显示排队位置）', async () => {
    const w = setup({ capacity: 1 });
    await Promise.all([
      w.lifecycle.handle(w.deliveryFor('01A')),
      w.lifecycle.handle(w.deliveryFor('02B')),
      w.lifecycle.handle(w.deliveryFor('03C')),
    ]);

    // B、C 的轨迹必须是 running → queued → running：中间那段就是「被领走但在等沙箱」，
    // 此时 status=queued、started_at 为空 —— /api/tasks/:id/queue 只统计 status='queued'，
    // 所以它照样返回排队位置，前端也显示「排队中 · 前面还有 N 个任务」。
    for (const id of ['02B', '03C']) {
      const trace = w.traces.filter((t) => t.taskId === id);
      expect(trace.map((t) => t.call)).toEqual(['running', 'queued', 'running', 'finish']);
      expect(trace[1]).toMatchObject({ status: 'queued', startedAt: null });
    }
    // 每个等待的任务都有一条用户能看懂的进度
    for (const id of ['02B', '03C']) {
      expect(
        w.events.some((e) => e.taskId === id && e.kind === 'step' && e.title === CAPACITY_WAITING_TEXT),
        `${id} 缺少排队提示`,
      ).toBe(true);
    }
    // A 没有等待：只有一次 running
    expect(w.traces.filter((t) => t.taskId === '01A').map((t) => t.call)).toEqual(['running', 'finish']);
  });

  it('等待期间被用户取消 → canceled 收尾、ack 一次、不执行', async () => {
    const w = setup({ capacity: 0 }); // 永远没有容量
    w.canceled.add('02B');

    const result = await w.lifecycle.handle(w.deliveryFor('02B'));

    expect(result.outcome).toBe('canceled');
    expect(w.finished).toEqual([{ taskId: '02B', status: 'canceled' }]);
    expect(w.acks.get('02B')).toBe(1);
    expect(w.published).toEqual([]);
    expect(w.execution).toEqual([]); // 没有跑 agent
  });

  it('等满上限仍没容量 → 退回 retry 队列（attempt 不变），不写 failed', async () => {
    const w = setup({ capacity: 0, maxWaitMs: 0 });

    const result = await w.lifecycle.handle(w.deliveryFor('01A'));

    expect(result.outcome).toBe('retry');
    expect(result.reason).toBe('capacity');
    expect(w.published).toEqual(['01A']);
    expect(w.finished).toEqual([]);
    expect(w.acks.get('01A')).toBe(1);
    // 放弃前已经把任务放回 queued（否则 retry 回来时 markRunning 抢不到）
    expect(w.rows.get('01A')?.status).toBe('queued');
  });
});
