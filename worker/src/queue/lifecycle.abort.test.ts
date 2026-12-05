// issue #24：worker 中止（断线）不能被误判成普通失败。
// 根因是 catch 里重新调 deps.getSignal()——main.ts 断线后 3 秒会 resetAbort() 换新 controller，
// 重取就读到「新的、没被中止的」signal，于是 abort 变成 retry（requeue + publishRetry）。
// 这里用内存假实现把那个时序钉死，不碰外部服务，CI 里跑。
import { describe, expect, it } from 'vitest';
import { SandboxCapacityError, type Sandbox } from '@fcloud/shared';
import type { Db, TaskRow } from '../db/mysql.js';
import type { RedisClient } from '../db/redis.js';
import type { ObjectStore } from '../storage/s3.js';
import type { Delivery, QueueClient } from './rabbit.js';
import { createLifecycle, type LifecycleDeps } from './lifecycle.js';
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

interface Recorder {
  published: Array<Record<string, unknown>>;
  requeued: number;
  finished: Array<{ status: string; error?: string | null }>;
  acked: number;
}

function setup(opts: { getSignal?: () => AbortSignal; llm: LLMClient; capacity?: boolean; onCreate?: () => void }) {
  const rec: Recorder = { published: [], requeued: 0, finished: [], acked: 0 };
  const row = makeTask();
  const db = {
    async getTask() {
      return row;
    },
    async isTerminal() {
      return false;
    },
    async markRunning() {
      return true;
    },
    async markVerifying() {},
    async requeueTask() {
      rec.requeued += 1;
    },
    async finishTask(o: { status: string; error?: string | null }) {
      rec.finished.push({ status: o.status, error: o.error ?? null });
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
  const redis = {
    async publishProgress() {},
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
  const store = {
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
  } as unknown as ObjectStore;
  const queue = {
    async assertQueues() {},
    async consume() {},
    async cancelConsumers() {},
    async publishRetry(m: Record<string, unknown>) {
      rec.published.push(m);
    },
    async publishTask() {},
    async queueDepth() {
      return 0;
    },
    onDisconnect() {},
    async close() {},
  } as unknown as QueueClient;
  const sandbox = {
    id: 'sbx-1',
    destroyed: 0,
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
    async destroy() {
      sandbox.destroyed += 1;
    },
  } as unknown as Sandbox & { destroyed: number };

  const deps: LifecycleDeps = {
    db,
    redis,
    store,
    driver: {
      async create() {
        opts.onCreate?.();
        if (opts.capacity) throw new SandboxCapacityError('沙箱容量已满（4/4）');
        return sandbox;
      },
    },
    queue,
    llm: opts.llm,
    filesBaseUrl: 'http://127.0.0.1:8088/p',
    capacity: TEST_CAPACITY,
    agent: { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    ...(opts.getSignal ? { getSignal: opts.getSignal } : {}),
  };

  const delivery: Delivery = {
    message: { v: 1, taskId: 'task-1', type: 'site', attempt: 1 },
    raw: {} as Delivery['raw'],
    redelivered: false,
    ack: () => {
      rec.acked += 1;
    },
  };
  return { lifecycle: createLifecycle(deps), rec, delivery, sandbox };
}

describe('worker 中止（断线）：不能被误判成普通失败（issue #24）', () => {
  it('signal 未换 controller：outcome=aborted，不 requeue、不 publishRetry、不 ack', async () => {
    const controller = new AbortController();
    const llm: LLMClient = {
      async complete() {
        controller.abort();
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      },
    };
    const { lifecycle, rec, delivery, sandbox } = setup({ getSignal: () => controller.signal, llm });

    const result = await lifecycle.handle(delivery);

    expect(result.outcome).toBe('aborted');
    expect(rec.requeued).toBe(0);
    expect(rec.published).toHaveLength(0);
    expect(rec.finished).toHaveLength(0);
    expect(rec.acked).toBe(0);
    expect(sandbox.destroyed).toBe(1); // finally 仍然销毁沙箱
  });

  it('**竞态**：abort 后重连换掉了 controller，异常才回到 catch —— 仍必须是 aborted', async () => {
    // 模拟 main.ts 的真实行为：onDisconnect 里 abortAll.abort()，
    // 3 秒后 reconnectConsumers() 里 resetAbort() 把 controller 换成新的（未中止）。
    let controller = new AbortController();
    const getSignal = (): AbortSignal => controller.signal;

    const llm: LLMClient = {
      async complete() {
        controller.abort(); // 断线 → 中止进行中的任务
        controller = new AbortController(); // 重连 → 换成新的、未中止的 controller
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      },
    };
    const { lifecycle, rec, delivery, sandbox } = setup({ getSignal, llm });

    const result = await lifecycle.handle(delivery);

    // 修复前这里拿到的是 retry（published=1、requeued=1）——就是 issue #24 报的现象。
    expect(result.outcome).toBe('aborted');
    expect(rec.requeued).toBe(0);
    expect(rec.published).toHaveLength(0);
    expect(rec.finished).toHaveLength(0);
    expect(rec.acked).toBe(0);
    expect(sandbox.destroyed).toBe(1);
  });

  it('signal 已被 abort：在异常路径的其它错误上也按 aborted（不写 failed）', async () => {
    const controller = new AbortController();
    const llm: LLMClient = {
      async complete() {
        controller.abort();
        // 断线时网关往往不是干净 AbortError，可能是一个普通网络错误。
        throw new Error('fetch failed: ECONNRESET');
      },
    };
    const { lifecycle, rec, delivery } = setup({ getSignal: () => controller.signal, llm });

    const result = await lifecycle.handle(delivery);

    expect(result.outcome).toBe('aborted');
    expect(rec.published).toHaveLength(0);
    expect(rec.finished).toHaveLength(0);
  });

  it('signal 没 abort 的普通错误仍然重试（不能把 abort 判断放宽成「什么错都中止」）', async () => {
    const controller = new AbortController();
    const llm: LLMClient = {
      async complete() {
        throw new Error('模拟 LLM 网关 502');
      },
    };
    const { lifecycle, rec, delivery } = setup({ getSignal: () => controller.signal, llm });

    const result = await lifecycle.handle(delivery);

    expect(result.outcome).toBe('retry');
    expect(rec.published).toHaveLength(1);
    expect(rec.published[0]).toMatchObject({ taskId: 'task-1', attempt: 2 });
    expect(rec.requeued).toBe(1);
  });
});

describe('沙箱容量不足（issue #109）：等待期间断线不能 ack、不能写终态', () => {
  it('等待容量时 signal 中止 → aborted：不 ack、不 publishRetry、不写终态', async () => {
    const llm: LLMClient = {
      async complete() {
        throw new Error('不该被调用：容量检查在跑 agent 之前');
      },
    };
    const controller = new AbortController();
    // 第一次建沙箱就容量不足，同时连接断了（模拟正好在这时 broker 重启）
    const { lifecycle, rec, delivery, sandbox } = setup({
      llm,
      capacity: true,
      getSignal: () => controller.signal,
      onCreate: () => controller.abort(),
    });

    const result = await lifecycle.handle(delivery);

    // 与 #24 同一个原则：worker 自己的中止不能变成一次「失败重试」
    expect(result.outcome).toBe('aborted');
    expect(rec.acked).toBe(0);
    expect(rec.published).toHaveLength(0);
    expect(rec.finished).toHaveLength(0);
    expect(sandbox.destroyed).toBe(0); // create 抛错，没有沙箱可销毁
    // 消息不 ack：broker 重投后由新 worker 接管（任务在库里是 queued，等容量期间让出去的）
  });
});
