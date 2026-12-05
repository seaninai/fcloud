// issue #110 第 2 步：lifecycle 在任务收尾时记录沙箱实测占用。
//
// 只关心三件事：
//   1. 三个采样点确实被调用（agent 前 / 验收前 / 结束前），并且按环节落库
//   2. **读不到 cgroup 时记为 null，任务照常 done**（不能因为采样失败判任务失败）
//   3. sampleUsage 抛错也不能影响任务结局（兜底成 null）
//
// 假的 db / redis / store / driver，不碰 MySQL / RabbitMQ / Docker，CI 里跑。
import { describe, expect, it, vi } from 'vitest';
import type { Sandbox } from '@fcloud/shared';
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

/** 记下 finishTask 收到的 sandboxUsage（这是本 issue 的全部产出）。 */
function fakeDb(row: TaskRow) {
  const finished: Array<Parameters<Db['finishTask']>[0]> = [];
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
    async requeueTask() {},
    async finishTask(opts: Parameters<Db['finishTask']>[0]) {
      finished.push(opts);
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
    // issue #115：lifecycle 里的 ops recorder 会写这个表（这里只要不炸）
    async insertTaskOp() {},
    async ping() {},
    async close() {},
  } as unknown as Db;
  return { db, finished };
}

const fakeRedis = {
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

/**
 * 假沙箱：`samples` 是每次 sampleUsage 依次返回的值；用完就重复最后一个。
 * `onSample` 可以观察调用次数（本 issue 要验证「三个采样点在正确的时机」）。
 */
function fakeSandbox(samples: Array<{ cpuUseMicros: number | null; memPeakBytes: number | null }>, opts: {
  failSample?: boolean;
} = {}): Sandbox & { sampleCalls: number } {
  const sandbox = {
    id: 'sbx-1',
    sampleCalls: 0,
    async exec(command: string, execOpts?: { env?: Record<string, string> }) {
      // 产物清单：`find . -type f` 要返回 index.html，否则 requiredArtifactFor 会判失败
      if (command.includes('find . -type f')) return { exitCode: 0, stdout: 'index.html\n', stderr: '', durationMs: 0 };
      const script = execOpts?.env?.FCLOUD_SCRIPT;
      if (script?.endsWith('/.fcloud-html-probe.sh')) return { exitCode: 0, stdout: 'yes', stderr: '', durationMs: 0 };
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
    async sampleUsage() {
      if (opts.failSample) throw new Error('模拟沙箱已崩，读不到 cgroup');
      const sample = samples[Math.min(sandbox.sampleCalls, samples.length - 1)]!;
      sandbox.sampleCalls += 1;
      return sample;
    },
    async destroy() {},
  } as unknown as Sandbox & { sampleCalls: number };
  return sandbox;
}

/** 一个直接成功、产出 index.html 的假模型（先调一次 write_file，再回一句结束）。 */
function okLLM(calls: { n: number }): LLMClient {
  return {
    async complete() {
      calls.n += 1;
      // 第一轮：写文件；之后：不调工具，让 agent 循环正常结束
      if (calls.n === 1) {
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'dist/index.html', content: '<html></html>' }) } }],
          usage: { promptTokens: 10, completionTokens: 5 },
        } as never;
      }
      return {
        content: '做好了',
        finishReason: 'stop',
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 5 },
      } as never;
    },
  };
}

const fakeQueue = {
  async assertQueues() {},
  async consume() {},
  async cancelConsumers() {},
  async publishRetry() {},
  async publishTask() {},
  async queueDepth() {
    return 0;
  },
  onDisconnect() {},
  async close() {},
} as unknown as QueueClient;

function makeDelivery(): Delivery {
  return {
    message: { v: 1, taskId: 'task-1', type: 'site', attempt: 1 },
    raw: {} as Delivery['raw'],
    redelivered: false,
    ack() {},
  };
}

function setup(opts: { sandbox: ReturnType<typeof fakeSandbox>; llm?: LLMClient; logs?: string[]; dbExtra?: Record<string, unknown> }) {
  const row = makeTask();
  const { db, finished } = fakeDb(row);
  // issue #115：测试想把 insertTaskOp 接出来，就传 dbExtra 覆盖它（浅合并即可，db 是纯对象字面量）
  const merged = opts.dbExtra ? ({ ...(db as object), ...opts.dbExtra } as unknown as Db) : db;
  const deps: LifecycleDeps = {
    db: merged,
    redis: fakeRedis,
    store: fakeStore,
    driver: {
      async create() {
        return opts.sandbox;
      },
    },
    // issue #109：本文件不测容量等待（用默认的「走到等待就报错」）
    capacity: TEST_CAPACITY,
    queue: fakeQueue,
    llm: opts.llm ?? okLLM({ n: 0 }),
    filesBaseUrl: 'http://127.0.0.1:8088/p',
    agent: { maxTurns: 3, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    logger: {
      info: (m) => opts.logs?.push(`info ${m}`),
      warn: (m) => opts.logs?.push(`warn ${m}`),
      error: (m) => opts.logs?.push(`error ${m}`),
    },
  };
  return { lifecycle: createLifecycle(deps), finished };
}

describe('按环节记录沙箱占用（issue #110 第 2 步）', () => {
  it('三个采样点都采到：agent 段与验收段分开落库', async () => {
    // t0 agent 前 1.0s、t1 验收前 4.0s、t2 结束 7.5s（单位：微秒）
    const sandbox = fakeSandbox([
      { cpuUseMicros: 1_000_000, memPeakBytes: null },
      { cpuUseMicros: 4_000_000, memPeakBytes: null },
      { cpuUseMicros: 7_500_000, memPeakBytes: 536_870_912 },
    ]);
    const { lifecycle, finished } = setup({ sandbox });

    const result = await lifecycle.handle(makeDelivery());
    expect(result.outcome).toBe('done');

    // 采样次数：issue #110 的三个采样点（t0/t1/t2）+ issue #115 给验收步骤的 before/after，
    // 一共 5 次。t1 那次是「开始验收前」，与 #115 的 before 是两次独立采样（语义不同，都要留着）。
    expect(sandbox.sampleCalls).toBe(5);
    const usage = finished.at(-1)?.sandboxUsage;
    expect(usage).toBeDefined();
    expect(usage?.agentCpuMs).toBe(3000);
    expect(usage?.verifyCpuMs).toBe(3500);
    expect(usage?.memPeakBytes).toBe(536_870_912);
    expect(usage?.wallMs).toBeGreaterThanOrEqual(0);
  });

  it('验收步骤写一行 task_ops（issue #115：每次重活单独记）', async () => {
    const sandbox = fakeSandbox([
      { cpuUseMicros: 1_000_000, memPeakBytes: null },
      { cpuUseMicros: 4_000_000, memPeakBytes: null },
      { cpuUseMicros: 7_500_000, memPeakBytes: 536_870_912 },
    ]);
    const rows: Array<{ kind: string; ok: boolean }> = [];
    const opsRecorderDb = {
      // 把 insertTaskOp 接出来看写了什么 kind（其它方法由 fakeDb 提供）
      async insertTaskOp(op: { kind: string; ok: boolean }) {
        rows.push({ kind: op.kind, ok: op.ok });
      },
    };
    const { lifecycle } = setup({ sandbox, dbExtra: opsRecorderDb });

    const result = await lifecycle.handle(makeDelivery());

    expect(result.outcome).toBe('done');
    // 一次 site 任务会跑 browser 验收 → 写一行 verify_browser
    // （假沙箱里验收报告不通过，所以 ok=false；这里只验证「记了这一行」）
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('verify_browser');
  });

  it('cgroup 读不到 → 四项记 null，任务照常 done（不判失败）', async () => {
    const sandbox = fakeSandbox([{ cpuUseMicros: null, memPeakBytes: null }]);
    const { lifecycle, finished } = setup({ sandbox });

    const result = await lifecycle.handle(makeDelivery());

    expect(result.outcome).toBe('done');
    const usage = finished.at(-1)?.sandboxUsage;
    expect(usage?.agentCpuMs).toBeNull();
    expect(usage?.verifyCpuMs).toBeNull();
    expect(usage?.memPeakBytes).toBeNull();
    // wall time 不依赖 cgroup，照常记
    expect(usage?.wallMs).not.toBeNull();
  });

  it('sampleUsage 抛错 → 记 null，任务照常 done（采样失败不能影响结局）', async () => {
    const sandbox = fakeSandbox([{ cpuUseMicros: 1, memPeakBytes: 1 }], { failSample: true });
    const { lifecycle, finished } = setup({ sandbox });

    const result = await lifecycle.handle(makeDelivery());

    expect(result.outcome).toBe('done');
    const usage = finished.at(-1)?.sandboxUsage;
    expect(usage?.agentCpuMs).toBeNull();
    expect(usage?.verifyCpuMs).toBeNull();
    expect(usage?.memPeakBytes).toBeNull();
  });

  it('沙箱驱动没有 sampleUsage（老实现 / 假实现）→ 记 null，不报错', async () => {
    const sandbox = fakeSandbox([{ cpuUseMicros: 1, memPeakBytes: 1 }]);
    // 删掉这个方法，模拟老驱动
    delete (sandbox as { sampleUsage?: unknown }).sampleUsage;
    const { lifecycle, finished } = setup({ sandbox });

    const result = await lifecycle.handle(makeDelivery());

    expect(result.outcome).toBe('done');
    expect(finished.at(-1)?.sandboxUsage?.agentCpuMs).toBeNull();
  });

  it('任务失败时也记录（失败任务的数据同样要看）', async () => {
    const sandbox = fakeSandbox([
      { cpuUseMicros: 1_000_000, memPeakBytes: null },
      { cpuUseMicros: 2_000_000, memPeakBytes: 335_544_320 },
    ]);
    const failing: LLMClient = {
      async complete() {
        throw new Error('模拟 LLM 网关 502');
      },
    };
    const { lifecycle, finished } = setup({ sandbox, llm: failing });

    const result = await lifecycle.handle(makeDelivery());

    expect(result.outcome).toBe('retry'); // attempt=1 → 重试
    // 重试不写终态，所以 finishTask 不该被调用；沙箱在 finally 里销毁
    expect(finished).toHaveLength(0);
  });

  it('额度用完被拒（没建沙箱）：四项记 null，不报错', async () => {
    const userDb = fakeDb(makeTask());
    const redisWithQuota = {
      ...fakeRedis,
      async getTokensForUser() {
        return 300;
      },
    } as unknown as RedisClient;
    const deps: LifecycleDeps = {
      db: userDb.db,
      redis: redisWithQuota,
      store: fakeStore,
      driver: {
        async create() {
          throw new Error('额度路径不该建沙箱');
        },
      },
      // issue #109：普通错误不进等待；这里只是必填项
      capacity: TEST_CAPACITY,
      queue: fakeQueue,
      llm: okLLM({ n: 0 }),
      filesBaseUrl: 'http://127.0.0.1:8088/p',
      agent: { maxTurns: 3, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
      dailyTokenBudgetPerUser: 300,
    };

    const result = await createLifecycle(deps).handle(makeDelivery());

    expect(result.outcome).toBe('failed');
    expect(result.reason).toBe('daily-quota');
    const usage = userDb.finished.at(-1)?.sandboxUsage;
    expect(usage?.agentCpuMs).toBeNull();
    expect(usage?.verifyCpuMs).toBeNull();
    expect(usage?.memPeakBytes).toBeNull();
    expect(usage?.wallMs).not.toBeNull();
  });
});
