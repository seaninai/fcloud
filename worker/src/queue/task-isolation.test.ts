// 2026-12 事故：「一条消息超时 → 整个 worker 的任务全死」的隔离测试。
//
// 线上经过：RabbitMQ 默认 consumer_timeout = 30 分钟。任务「等沙箱容量（最多 30 分钟）+ 运行」
// 超过 30 分钟没 ack，broker 关闭整个 channel（PRECONDITION_FAILED: delivery acknowledgement
// timed out），该 channel 上所有未 ack 消息一起被退回。worker 的 abortAll 又在 channel 一断就
// 中止所有进行中的任务并销毁沙箱 —— 一个任务超时，整个 worker 的任务全部陪葬。
//
// 这个文件用内存假实现（不碰 MySQL / RabbitMQ / k8s），覆盖 8 个修复点。
import { describe, expect, it, vi } from 'vitest';import type { Sandbox, SandboxCreateOptions } from '@fcloud/shared';
import type { Db, TaskRow } from '../db/mysql.js';
import type { RedisClient } from '../db/redis.js';
import type { ObjectStore } from '../storage/s3.js';
import type { Delivery, QueueClient } from './rabbit.js';
import {
  LEASE_STALE_MS,
  MAX_FIX_ROUNDS,
  SLIDES_MAX_FIX_ROUNDS,
  WATCHDOG_MARGIN_MS,
  WATCHDOG_TEXT,
  createLifecycle,
  watchdogLimitMs,
  type LifecycleDeps,
} from './lifecycle.js';
import { SandboxLostError } from '../sandbox/errors.js';
import { sandboxPodName } from '../sandbox/k8s-spec.js';
import { TEST_CAPACITY } from '../test-support/fakes.js';
import type { LLMClient } from '../llm/types.js';

const TASK_ID = 'task-1';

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

interface FakeDbOptions {
  /** 心跳是否新鲜（模拟「另一个 worker 还在跑」）。 */
  freshHeartbeat?: boolean;
  /** markRunning 是否允许成功（false = 另一个 worker 抢先了）。 */
  takeable?: boolean;
  /** isHeartbeatFresh 是否实现（否则测试老行为）。 */
  withHeartbeatMethod?: boolean;
}

function fakeDb(row: TaskRow, opts: FakeDbOptions = {}) {
  const state = {
    attempt: row.attempt,
    status: row.status as string,
    heartbeatCalls: 0,
    staleHeartbeatPassed: undefined as number | undefined,
  };
  const calls = {
    finished: [] as Array<{ status: string; error?: string | null }>,
    markRunningOpts: [] as Array<Record<string, unknown>>,
    requeued: 0,
  };
  const db = {
    async getTask() {
      return { ...row, attempt: state.attempt, status: state.status as TaskRow['status'] };
    },
    async isTerminal() {
      return ['done', 'failed', 'canceled'].includes(state.status);
    },
    async markRunning(_taskId: string, o?: Record<string, unknown>) {
      calls.markRunningOpts.push(o ?? {});
      if (opts.takeable === false) return false;
      state.staleHeartbeatPassed = o?.requireStaleHeartbeatMs as number | undefined;
      const incoming = (o?.attempt as number | undefined) ?? state.attempt;
      state.attempt = Math.max(state.attempt, incoming) + (o?.bumpOnTakeover === true ? 1 : 0);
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
    async heartbeat() {
      state.heartbeatCalls += 1;
    },
    async isHeartbeatFresh() {
      return opts.freshHeartbeat === true;
    },
    async getHistory() {
      return [];
    },
    async insertMessage() {},
    async insertArtifact() {},
    async touchConversation() {},
    async ping() {},
    async close() {},
  } satisfies Partial<Record<keyof Db, unknown>>;
  if (opts.withHeartbeatMethod === false) {
    delete (db as Record<string, unknown>).isHeartbeatFresh;
  }
  return { db: db as unknown as Db, state, calls };
}

function fakeRedis() {
  const events: Array<{ kind: string; data: unknown }> = [];
  let canceled = false;
  const redis = {
    async publishProgress(e: { kind: string; data: unknown }) {
      events.push({ kind: e.kind, data: e.data });
    },
    async isCanceled() {
      return canceled;
    },
    async setCanceled() {
      canceled = true;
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
  return {
    redis,
    events,
    cancel: () => {
      canceled = true;
    },
  };
}

/** 记下 checkpoint / destroy 的调用顺序，供「取消时先存档」用。 */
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

function fakeSandbox(order: string[], onExec?: () => Promise<void>): Sandbox {
  // 用内存文件系统模拟沙箱：write_file 真的能写、list_dir 真的能列，
  // 这样 agent 的交付物检查（listArtifactFiles）才能通过、任务才走得到 done。
  const files = new Map<string, string>();
  return {
    id: 'sbx-1',
    async exec(cmd: string) {
      if (onExec) await onExec();
      // listArtifactFiles 跑的是 `find . -type f | sed ... | sort`：要真实回答，
      // 否则 agent 的 hasDeliverable 永远为 false、任务走不到 done。
      if (/find \. -type f/.test(cmd)) {
        const dir = (/cd\s+([^\s;&|]+)/.exec(cmd)?.[1] ?? '/workspace/dist').replace(/\\/g, '/').replace(/\/$/, '');
        const out = [...files.keys()]
          .filter((p) => p.startsWith(dir + '/'))
          .map((p) => p.slice(dir.length + 1));
        return { exitCode: 0, stdout: out.join('\n'), stderr: '', durationMs: 0 };
      }
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 };
    },
    async writeFile(path: string, data: string | Uint8Array) {
      files.set(path, typeof data === 'string' ? data : new TextDecoder().decode(data));
    },
    async readFile(path: string) {
      const content = files.get(path);
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return new TextEncoder().encode(content);
    },
    async putArchive() {},
    async getArchive() {
      return new Uint8Array();
    },
    async destroy() {
      order.push('destroy');
    },
    async sampleUsage() {
      return { cpuUseMicros: null, memPeakBytes: null };
    },
  } as unknown as Sandbox;
}

/** 永远抛错的 LLM：让任务每次执行都失败（用来配合重投 / 失联）。 */
function failingLLM(error: Error = new Error('模拟 LLM 网关 502')): LLMClient {
  return {
    async complete() {
      throw error;
    },
  };
}

/** 一次成功（交一个 index.html）的 LLM：产出能让任务走到 done。 */
function workingLLM(): LLMClient {
  let calls = 0;
  return {
    async complete() {
      calls += 1;
      if (calls === 1) {
        return {
          content: null,
          toolCalls: [{ id: 'c1', type: 'function' as const, function: { name: 'write_file', arguments: JSON.stringify({ path: '/workspace/dist/index.html', content: '<h1>hi</h1>' }) } }],
          usage: { promptTokens: 1, completionTokens: 1 },
          finishReason: 'tool_calls' as const,
        };
      }
      return {
        content: '做完了',
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1 },
        finishReason: 'stop' as const,
      };
    },
  } as unknown as LLMClient;
}

function delivery(attempt: number, opts: { redelivered?: boolean; open?: boolean } = {}) {
  let acked = 0;
  const d: Delivery = {
    message: { v: 1, taskId: TASK_ID, type: 'site', attempt },
    raw: {} as Delivery['raw'],
    redelivered: opts.redelivered === true,
    ack: () => {
      acked += 1;
    },
    isChannelOpen: () => opts.open !== false,
  };
  return { d, acks: () => acked };
}

function setup(o: {
  row?: TaskRow;
  dbOpts?: FakeDbOptions;
  llm?: LLMClient;
  agentMaxDurationMs?: number;
  sandbox?: () => Sandbox;
} = {}) {
  const order: string[] = [];
  const { db, state, calls } = fakeDb(makeTask(o.row), o.dbOpts);
  const { redis, events, cancel } = fakeRedis();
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
  const createSandbox = vi.fn(async (_o: SandboxCreateOptions) => (o.sandbox ? o.sandbox() : fakeSandbox(order)));
  const deps: LifecycleDeps = {
    db,
    redis,
    store: fakeStore(order),
    driver: { create: createSandbox },
    queue,
    llm: o.llm ?? failingLLM(),
    filesBaseUrl: 'http://127.0.0.1:8088/p',
    capacity: TEST_CAPACITY,
    agent: {
      maxTurns: 10,
      maxTokens: 100_000,
      maxDurationMs: o.agentMaxDurationMs ?? 0,
      contextWindow: 200_000,
      maxOutputTokens: 8192,
    },
  };
  return { lifecycle: createLifecycle(deps), state, calls, published, events, order, createSandbox, cancel, deps };
}

describe('channel 断开不连坐（2026-12 事故第 2 条）', () => {
  it('delivery 的 channel 已关：任务照常跑完，不 ack 旧 tag，状态写进数据库', async () => {
    const { lifecycle, state, calls } = setup({ llm: workingLLM() });
    const { d, acks } = delivery(1, { open: false });

    const result = await lifecycle.handle(d);

    expect(result.outcome).toBe('done');
    // 关键：channel 已关 → 不 ack（broker 已经把消息退回队列了）
    expect(acks()).toBe(0);
    // 但状态照常落库
    expect(state.status).toBe('done');
    expect(calls.finished).toHaveLength(1);
  });

  it('随后 broker 重投的同一条消息被「终态跳过」并 ack', async () => {
    const first = setup({ llm: workingLLM() });
    const { d } = delivery(1, { open: false });
    await first.lifecycle.handle(d);

    // 模拟重投：同一个 db（状态已是 done），新 delivery（channel 正常）
    const second = setup({ row: { status: 'done' } as TaskRow });
    const { d: again, acks: acks2 } = delivery(1, { redelivered: true });
    const result = await second.lifecycle.handle(again);

    expect(result).toMatchObject({ outcome: 'skipped', reason: 'terminal' });
    expect(acks2()).toBe(1); // 终态跳过要 ack，否则 broker 会无限重投
  });

  it('channel 正常时照旧 ack 一次', async () => {
    const { lifecycle } = setup({ llm: workingLLM() });
    const { d, acks } = delivery(1, { open: true });
    const result = await lifecycle.handle(d);
    expect(result.outcome).toBe('done');
    expect(acks()).toBe(1);
  });
});

describe('本进程正在运行的任务收到重投（第 2 条之二）', () => {
  it('不重做，把新 delivery 挂到正在运行的那次上，运行结束后 ack 新 delivery', async () => {
    // 让第一次运行卡在「agent 写文件」这一步（此时已经登记进 inflightRuns），
    // 等我们插入重投。用 writeFile 而不是 exec：exec 也被 listArtifactFiles 用到，
    // 卡住它就卡住了产物检查。
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const base = fakeSandbox([]);
    const slowSandbox = {
      ...base,
      async writeFile(path: string, data: string | Uint8Array) {
        await gate;
        return base.writeFile(path, data);
      },
    } as unknown as Sandbox;

    const { lifecycle, createSandbox } = setup({ llm: workingLLM(), sandbox: () => slowSandbox });
    const { d: first, acks: firstAcks } = delivery(1);

    const p1 = lifecycle.handle(first);
    // 等第一次真正登记进 inflightRuns
    await vi.waitFor(() => expect(lifecycle.inflightTaskIds()).toContain(TASK_ID), { timeout: 2_000 });

    const { d: second, acks: secondAcks } = delivery(1, { redelivered: true });
    const r2 = await lifecycle.handle(second);
    expect(r2).toMatchObject({ outcome: 'skipped', reason: 'in-flight-here' });
    expect(secondAcks()).toBe(0); // 挂上去，先不 ack

    release();
    const r1 = await p1;
    expect(r1.outcome).toBe('done');
    // 第一次自己的 ack + 挂上来的那次
    expect(firstAcks()).toBe(1);
    expect(secondAcks()).toBe(1);
    expect(lifecycle.inflightTaskIds()).not.toContain(TASK_ID);
    // 只建了一个沙箱：没有重做
    expect(createSandbox).toHaveBeenCalledTimes(1);
    expect(slowSandbox).toBeDefined();
  });
});

describe('另一个 worker 收到重投：心跳租约（第 2 条之三）', () => {
  it('heartbeat 新鲜：不接管，退回 retry 并 ack，不建沙箱', async () => {
    const { lifecycle, createSandbox, published, calls } = setup({
      row: { status: 'running' } as TaskRow,
      dbOpts: { freshHeartbeat: true },
    });
    const { d, acks } = delivery(1, { redelivered: true });
    const result = await lifecycle.handle(d);

    expect(result).toMatchObject({ outcome: 'retry', reason: 'lease-fresh' });
    expect(createSandbox).not.toHaveBeenCalled();
    expect(acks()).toBe(1);
    expect(published).toHaveLength(1); // 30s 后再问
    expect(calls.markRunningOpts).toHaveLength(0); // 根本没尝试抢
  });

  it('heartbeat 过期：允许接管，markRunning 收到 requireStaleHeartbeatMs', async () => {
    const { lifecycle, calls } = setup({
      row: { status: 'running' } as TaskRow,
      dbOpts: { freshHeartbeat: false },
    });
    const { d } = delivery(1, { redelivered: true });
    await lifecycle.handle(d);

    const opts = calls.markRunningOpts[0];
    expect(opts?.allowTakeover).toBe(true);
    expect(opts?.requireStaleHeartbeatMs).toBe(LEASE_STALE_MS);
  });

  it('没有 isHeartbeatFresh 的假 db（老实现）退回老行为：直接接管', async () => {
    const { lifecycle, calls } = setup({
      row: { status: 'running' } as TaskRow,
      dbOpts: { withHeartbeatMethod: false },
    });
    const { d } = delivery(1, { redelivered: true });
    await lifecycle.handle(d);
    expect(calls.markRunningOpts[0]?.allowTakeover).toBe(true);
  });

  it('运行中会刷心跳（每 30 秒一次，至少一启动就刷一次）', async () => {
    const { lifecycle, state } = setup({ llm: workingLLM() });
    const { d } = delivery(1);
    await lifecycle.handle(d);
    // 启动时 beat() 立刻跑一次
    expect(state.heartbeatCalls).toBeGreaterThanOrEqual(1);
  });
});

describe('看门狗上限（纯函数，第 1 条审查意见）', () => {
  it('site 等普通类型：maxDuration × (1 + 2 轮修复) + 20 分钟', () => {
    // 一个任务可能跑 1 次 agent + 最多 2 轮修复，每轮都有完整的 maxDurationMs。
    const oneRound = 15 * 60_000;
    expect(watchdogLimitMs('site', oneRound)).toBe(oneRound * (1 + MAX_FIX_ROUNDS) + WATCHDOG_MARGIN_MS);
    // 旧公式（maxDuration + 10 分钟）会把「跑完一轮 + 一轮修复」的正常任务误杀，这里固定住差别。
    expect(watchdogLimitMs('site', oneRound)).toBeGreaterThan(oneRound + 10 * 60_000);
    expect(WATCHDOG_MARGIN_MS).toBe(20 * 60_000);
  });

  it('slides 的修复轮上限是 SLIDES_MAX_FIX_ROUNDS（1 轮），上限更短', () => {
    const oneRound = 15 * 60_000;
    expect(watchdogLimitMs('slides', oneRound)).toBe(oneRound * (1 + SLIDES_MAX_FIX_ROUNDS) + WATCHDOG_MARGIN_MS);
    expect(watchdogLimitMs('slides', oneRound)).toBeLessThan(watchdogLimitMs('site', oneRound));
  });

  it('maxDurationMs = 0（不限时长）时不启用看门狗', () => {
    expect(watchdogLimitMs('site', 0)).toBe(0);
    expect(watchdogLimitMs('video', -1)).toBe(0);
  });
});

describe('单任务看门狗：只杀超时的那一个（第 3 条）', () => {
  it('一个任务卡住被看门狗中止，另一个正常完成', async () => {
    // 卡住那一份：让 agent 卡在 exec 不返回，看门狗才能触发
    let releaseStuck: () => void = () => {};
    const stuckGate = new Promise<void>((r) => {
      releaseStuck = r;
    });
    const stuckBase = fakeSandbox([]);
    const stuckSandbox = {
      ...stuckBase,
      async exec(cmd: string) {
        if (/find \. -type f/.test(cmd)) return stuckBase.exec(cmd);
        // 永不返回：只有看门狗的 abort 才能结束它
        await new Promise<void>((resolve) => stuckGate.then(() => resolve()).catch(() => resolve()));
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 };
      },
    } as unknown as Sandbox;

    // maxDurationMs = 1ms → 看门狗上限 = 1 × 3 + 20 分钟
    const stuck = setup({ llm: workingLLM(), agentMaxDurationMs: 1, sandbox: () => stuckSandbox });
    const healthy = setup({ llm: workingLLM() });

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { d: d1 } = delivery(1);
      const p1 = stuck.lifecycle.handle(d1);
      await vi.waitFor(() => expect(stuck.lifecycle.inflightTaskIds()).toContain(TASK_ID), { timeout: 3_000 });
      // 推进到看门狗触发（按新公式：maxDuration × 3 + 20 分钟）
      await vi.advanceTimersByTimeAsync(watchdogLimitMs('site', 1) + 100);
      // 看门狗已经 abort 了它自己的信号；放开卡住的 exec 让流程收尾
      releaseStuck();
      const r1 = await p1;
      // 看门狗触发 → 不是 canceled，而是进入重试（attempt 1 < 3）
      expect(r1).toMatchObject({ outcome: 'retry', reason: 'watchdog' });
      expect(stuck.state.status).not.toBe('canceled');
      expect(stuck.calls.finished).toHaveLength(0);
      // 喂回去的消息带 resume（新沙箱从检查点恢复后接着做）
      expect(stuck.published[0]).toMatchObject({ attempt: 2, resume: true });
      // 用户看到的是一句人话，不是「任务已取消」
      expect(
        stuck.events.some(
          (e) => e.kind === 'error' && String((e.data as { message?: string }).message ?? '').includes(WATCHDOG_TEXT),
        ),
      ).toBe(true);
      expect(
        stuck.events.some((e) => e.kind === 'error' && String((e.data as { message?: string }).message ?? '').includes('已取消')),
      ).toBe(false);

      // 另一个任务完全不受影响
      const { d: d2 } = delivery(1);
      const r2 = await healthy.lifecycle.handle(d2);
      expect(r2.outcome).toBe('done');
      // 健康任务的沙箱确实销毁了（不受看门狗影响）
      expect(healthy.order.filter((o) => o === 'destroy')).toHaveLength(1);
      // 卡住的那个进程内登记已经清理（不会影响后续任务）
      expect(stuck.lifecycle.inflightTaskIds()).not.toContain(TASK_ID);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);
});

describe('沙箱名与 uid 前置条件（第 4 条）', () => {
  it('Pod 名带 attempt，且长度不超过 63', () => {
    const id = 'a'.repeat(26);
    expect(sandboxPodName(id, 1)).toBe(`sbx-${id}-a1`);
    expect(sandboxPodName(id, 3)).toBe(`sbx-${id}-a3`);
    expect(sandboxPodName(id, 2).length).toBeLessThanOrEqual(63);
    // 不传 attempt 时退回老名字（老调用方 / 单测）
    expect(sandboxPodName(id)).toBe(`sbx-${id}`);
  });

  it('建沙箱时把 attempt 传给了 driver', async () => {
    const { lifecycle, createSandbox } = setup({ row: { attempt: 3 } as TaskRow, llm: workingLLM() });
    const { d } = delivery(3);
    await lifecycle.handle(d);
    expect(createSandbox.mock.calls[0]?.[0]?.attempt).toBe(3);
  });
});

describe('沙箱失联（第 5 条）', () => {
  it('agent 收到 SandboxLostError 立即结束，lifecycle 按可重试错误发 retry（不写 failed、不再调模型）', async () => {
    const lostSandbox = {
      ...fakeSandbox([]),
      async exec() {
        throw new SandboxLostError('沙箱 sbx-task-1-a1 已不存在');
      },
    } as unknown as Sandbox;
    const llm = failingLLM(new SandboxLostError('不该被调用'));
    const { lifecycle, published, calls, events } = setup({ llm, sandbox: () => lostSandbox });
    const { d, acks } = delivery(1);
    const result = await lifecycle.handle(d);

    expect(result).toMatchObject({ outcome: 'retry', reason: 'sandbox-lost' });
    expect(acks()).toBe(1);
    // 重试消息带 resume（新沙箱从检查点恢复后接着做）
    expect(published[0]).toMatchObject({ attempt: 2, resume: true });
    // 没有写 failed
    expect(calls.finished).toHaveLength(0);
    // 有一条日志说明「沙箱已丢失」
    expect(events.some((e) => e.kind === 'log' && String((e.data as { text?: string }).text ?? '').includes('沙箱已丢失'))).toBe(true);
  });

  it('attempt 用尽时写 failed，文案是给人看的', async () => {
    const lostSandbox = {
      ...fakeSandbox([]),
      async exec() {
        throw new SandboxLostError('沙箱已不存在');
      },
    } as unknown as Sandbox;
    const { lifecycle, calls } = setup({ row: { attempt: 3 } as TaskRow, llm: failingLLM(new SandboxLostError('不该被调用')), sandbox: () => lostSandbox });
    const { d } = delivery(3);
    const result = await lifecycle.handle(d);
    expect(result.outcome).toBe('failed');
    const finished = calls.finished[0];
    expect(finished?.error).toContain('回复「继续」');
    expect(finished?.error).not.toContain('红');
  });
});

describe('取消时先存档（第 6 条）', () => {
  it('用户取消：先调 checkpoint，再 destroy 沙箱', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    // 先建 setup 拿到它内部的 order（store 和沙箱都往它里面记），再给它换一个卡住的沙箱
    const s = setup({ llm: workingLLM() });
    const order = s.order;
    const base = fakeSandbox(order);
    const sandbox = {
      ...base,
      async exec(cmd: string) {
        // 产物检查（find）不能卡，否则取消时任务已经跑完了
        if (/find \. -type f/.test(cmd)) return base.exec(cmd);
        await gate;
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 };
      },
    } as unknown as Sandbox;
    s.createSandbox.mockImplementation(async () => sandbox);
    const { d } = delivery(1);
    const p = s.lifecycle.handle(d);

    // 等沙箱已建（cancelWatch 已启动）
    await vi.waitFor(() => expect(s.lifecycle.inflightTaskIds()).toContain(TASK_ID), { timeout: 3_000 });
    await new Promise((r) => setTimeout(r, 1_200)); // 让 cancelWatch 的 setInterval 至少跑一轮
    s.cancel(); // 写 cancel:<taskId>
    // 先确认存档发生（顺序上必须先于 destroy）
    await vi.waitFor(() => expect(order).toContain('checkpoint'), { timeout: 10_000 });
    // 放开卡住的 exec，让 agent 真的结束、走到 finally 里的 destroy
    release();
    // 等进程内登记清掉（任务已收尾），再查 destroy
    await vi.waitFor(() => expect(s.lifecycle.inflightTaskIds()).not.toContain(TASK_ID), { timeout: 10_000 });
    expect(order).toContain('destroy');
    expect(order.indexOf('checkpoint')).toBeLessThan(order.indexOf('destroy'));
    // 同一次执行只销毁一次：取消 watcher 和 finally 共用 destroyOnce
    expect(order.filter((o) => o === 'destroy')).toHaveLength(1);

    await p.catch(() => undefined);
  }, 30_000);

  it('checkpoint 超过 15 秒也照样 destroy（不卡住销毁）', async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slowCheckpointStore = {
      async uploadDir() { return []; },
      async get() { return null; },
      async put() {},
      // 永远不 resolve 的存档：模拟「打包卡住」
      async uploadSourceArchive() {
        order.push('checkpoint');
        return new Promise<{ key: string; size: number }>(() => {});
      },
      async restoreSourceArchive() { return false; },
      close() {},
    } as unknown as ObjectStore;
    const base = fakeSandbox(order);
    const sandbox = {
      ...base,
      async writeFile(path: string, data: string | Uint8Array) {
        await gate;
        return base.writeFile(path, data);
      },
    } as unknown as Sandbox;

    const { db } = fakeDb(makeTask());
    const { redis, cancel } = fakeRedis();
    const deps: LifecycleDeps = {
      db,
      redis,
      store: slowCheckpointStore,
      driver: { create: async () => sandbox },
      queue: { async publishRetry() {}, async cancelConsumers() {}, async close() {} } as unknown as QueueClient,
      llm: workingLLM(),
      filesBaseUrl: 'http://127.0.0.1:8088/p',
      capacity: TEST_CAPACITY,
      agent: { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    };
    const lifecycle = createLifecycle(deps);
    const { d } = delivery(1);
    const p = lifecycle.handle(d);

    await vi.waitFor(() => expect(lifecycle.inflightTaskIds()).toContain(TASK_ID), { timeout: 2_000 });
    cancel();

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await vi.waitFor(() => expect(order).toContain('checkpoint'), { timeout: 8_000 });
      await vi.advanceTimersByTimeAsync(16_000); // 超过 CANCEL_CHECKPOINT_TIMEOUT_MS
      await vi.waitFor(() => expect(order).toContain('destroy'), { timeout: 8_000 });
    } finally {
      vi.useRealTimers();
    }

    release();
    await p.catch(() => undefined);
  }, 25_000);
});
