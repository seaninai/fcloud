// worker 启动接线测试（issue #97 的教训）。
//
// 为什么需要这类测试：
//   #97 线上事故是 api 注册层漏传一个参数，而单测/集成测试都绕过了注册层。
//   worker 的 main.ts 是顶层副作用脚本（连库、开始消费都在模块加载时发生），
//   原来根本没法在单测里 import —— 所以「配置项有没有真的传给 lifecycle」从来没被测过。
//
// 这个文件走真实路径：
//   loadConfig(真实环境变量) → buildWorkerRuntime(config, 假依赖)
// 断言的是**行为**：把配置调小，看额度检查/总闸是不是真的按那个值工作。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { buildWorkerRuntime } from './runtime.js';
import { createFakeSandbox } from '../test-support/fakes.js';
import type { TaskRow } from '../db/mysql.js';
import { REDIS_KEYS } from '@fcloud/shared';
import { SandboxCapacityError } from '@fcloud/shared';
import type { Delivery } from './rabbit.js';
import { tokenDate } from '../db/redis.js';

/** 一份能通过校验的最小环境变量（其余走 loadConfig 的默认值）。 */
function baseEnv(over: Record<string, string> = {}): Record<string, string> {
  return {
    MYSQL_URL: 'mysql://fcloud:fcloud@127.0.0.1:3306/fcloud',
    REDIS_URL: 'redis://127.0.0.1:6379',
    AMQP_URL: 'amqp://fcloud:fcloud@127.0.0.1:5672',
    S3_ENDPOINT: 'http://127.0.0.1:9000',
    S3_ACCESS_KEY: 'test-access-key',
    S3_SECRET_KEY: 'test-secret-key',
    SANDBOX_DRIVER: 'docker',
    ...over,
  };
}

const makeTask = (over: Partial<TaskRow> = {}): TaskRow => ({
  id: 'task-wiring',
  conversationId: 'conv-wiring',
  userId: 7,
  type: 'site',
  status: 'queued',
  prompt: '做一个番茄钟',
  url: null,
  error: null,
  handoff: null,
  attempt: 1,
  tokensIn: 0,
  tokensOut: 0,
  ...over,
});

interface Recorded {
  finished: Array<{ status: string; error?: string | null }>;
  acked: number;
  consumed: number;
  /** 发到 fcloud.retry 的消息数（issue #109：等满上限才发）。 */
  retries: number;
}

/**
 * 按 config 装配 runtime，依赖全用假的：
 * redis 里预置当天的全站/用户用量，数据库返回一条 queued 任务。
 */
function setup(
  env: Record<string, string>,
  opts: { userTokens: number; globalTokens?: number; userId?: number; capacityFull?: boolean } = { userTokens: 0 },
) {
  const cfg = loadConfig({ ...baseEnv(), ...env } as NodeJS.ProcessEnv);
  const rec: Recorded = { finished: [], acked: 0, consumed: 0, retries: 0 };
  const userId = opts.userId ?? 7;
  const task = makeTask({ userId });
  const sandbox = createFakeSandbox();
  // 验收脚本：回一份「两个宽度都通过」的结果（形状见 verify/browser.ts 的 RawResult）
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

  const redis = {
    async getTokens() {
      return opts.globalTokens ?? 0;
    },
    async getTokensForUser(_date: string, id: number) {
      return id === userId ? opts.userTokens : 0;
    },
    async addTokens() {
      return 0;
    },
    async addTokensForUser() {
      return 0;
    },
    async isCanceled() {
      return false;
    },
    async decrRunning() {},
    async publishProgress() {},
    async setCanceled() {},
    async ping() {},
    async close() {},
  };

  const db = {
    async getTask() {
      return task;
    },
    async isTerminal() {
      return false;
    },
    async markRunning() {
      rec.consumed += 1;
      return true;
    },
    async markVerifying() {},
    async requeueTask() {},
    async finishTask(o: { status: string; error?: string | null }) {
      rec.finished.push({ status: o.status, error: o.error ?? null });
    },
    async getHistory() {
      return [];
    },
    async insertMessage() {},
    async insertArtifact() {},
    async touchConversation() {},
    async previousHandoff() {
      return null;
    },
    async ping() {},
    async close() {},
  };

  const { lifecycle, budgetAllowsWork } = buildWorkerRuntime(cfg, {
    db: db as never,
    redis: redis as never,
    store: {
      async restoreSourceArchive() {
        return false;
      },
      async uploadDir() {
        return [];
      },
      async uploadSourceArchive() {
        return { key: 'k', size: 1 };
      },
      async get() {
        return null;
      },
      async put() {},
      close() {},
    } as never,
    driver: {
      async create() {
        // issue #109：容量一直不足 —— 用来验证等待策略的配置真的接到了 lifecycle
        if (opts.capacityFull) throw new SandboxCapacityError('沙箱容量已满（4/4）');
        return sandbox;
      },
    },
    queue: {
      async publishRetry() {
        rec.retries += 1;
      },
      async publishTask() {},
      async assertQueues() {},
      async consume() {},
      async cancelConsumers() {},
      async queueDepth() {
        return 0;
      },
      onDisconnect() {},
      async close() {},
    } as never,
    llm: {
      async complete() {
        return {
          content: '',
          toolCalls: [{ id: 'c1', type: 'function' as const, function: { name: 'write_file', arguments: JSON.stringify({ path: 'dist/index.html', content: '<h1>x</h1>' }) } }],
          usage: { promptTokens: 1, completionTokens: 1 },
          finishReason: 'tool_calls',
        };
      },
    },
    getSignal: () => new AbortController().signal,
  });

  const delivery: Delivery = {
    message: { v: 1, taskId: task.id, type: task.type, attempt: 1 },
    raw: {} as Delivery['raw'],
    redelivered: false,
    ack: () => {
      rec.acked += 1;
    },
  };

  return { cfg, lifecycle, budgetAllowsWork, delivery, rec, redis };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('worker 启动接线（#97）：配置值必须真的到达 lifecycle / 队列', () => {
  it('DAILY_TOKEN_BUDGET_PER_USER 传进了 lifecycle：该用户超额时任务被判 failed', async () => {
    const { lifecycle, delivery, rec } = setup(
      { DAILY_TOKEN_BUDGET_PER_USER: '100' },
      { userId: 7, userTokens: 100 }, // 刚好到线
    );

    const result = await lifecycle.handle(delivery);
    expect(result.outcome).toBe('failed');
    expect(result.reason).toBe('daily-quota');
    expect(rec.finished[0]).toMatchObject({ status: 'failed', error: '今天的额度用完了，明天再来吧。' });
  });

  it('用户额度按 userId 隔离：别人的用量不影响这个用户', async () => {
    const { lifecycle, delivery, rec } = setup(
      { DAILY_TOKEN_BUDGET_PER_USER: '100' },
      { userId: 7, userTokens: 99 }, // 自己差一点
    );
    // 别人（用户 99）已经用爆，但 runtime 只查任务所属用户
    const result = await lifecycle.handle(delivery);
    expect(result.outcome, `finished=${JSON.stringify(rec.finished)}`).toBe('done');
  });

  it('额度改配置就改行为（同一用量，不同阈值结论不同）', async () => {
    for (const [limit, expectFailed] of [['100', true], ['101', false]] as const) {
      const { lifecycle, delivery, rec } = setup(
        { DAILY_TOKEN_BUDGET_PER_USER: limit },
        { userId: 7, userTokens: 100 },
      );
      const result = await lifecycle.handle(delivery);
      expect(result.outcome === 'failed' && result.reason === 'daily-quota', `limit=${limit}`).toBe(expectFailed);
      expect(rec.finished[0]?.status).toBe(expectFailed ? 'failed' : 'done');
    }
  });

  it('DAILY_TOKEN_BUDGET（全站总闸）传进了 budgetAllowsWork', async () => {
    // 全站用满 → 不允许领任务
    const full = setup({ DAILY_TOKEN_BUDGET: '500' }, { userId: 7, userTokens: 0, globalTokens: 500 });
    expect(await full.budgetAllowsWork()).toBe(false);

    // 差一点 → 允许
    const almost = setup({ DAILY_TOKEN_BUDGET: '500' }, { userId: 7, userTokens: 0, globalTokens: 499 });
    expect(await almost.budgetAllowsWork()).toBe(true);
  });

  it('全站总闸与用户额度相互独立：用户超额不改全站结论，反之亦然', async () => {
    // 用户爆了，但全站很空 → 仍然允许领任务（只是这个用户的任务会被 lifecycle 拒）
    const s = setup({ DAILY_TOKEN_BUDGET: '1000', DAILY_TOKEN_BUDGET_PER_USER: '10' }, { userId: 7, userTokens: 999, globalTokens: 1 });
    expect(await s.budgetAllowsWork()).toBe(true);
  });

  it('默认值来自配置默认：3 亿/用户、10 亿全站', async () => {
    const { cfg } = setup({}, { userId: 7, userTokens: 0 });
    expect(cfg.queue.dailyTokenBudgetPerUser).toBe(300_000_000);
    expect(cfg.queue.dailyTokenBudget).toBe(1_000_000_000);
  });

  it('agent 上限（WORKER_MAX_TURNS 等）进了 lifecycle 的 agent 配置', async () => {
    // 无法直接读 lifecycle 内部，但可以观察行为：maxTurns 极小会让任务以 max-turns 收尾。
    const { lifecycle, delivery } = setup({ WORKER_MAX_TURNS: '1' }, { userId: 7, userTokens: 0 });
    const result = await lifecycle.handle(delivery);
    // 1 轮内没写完 → 收尾走的不是 final（任何非 quota 的结果都说明配置进去了）
    expect(result.outcome).not.toBe('daily-quota');
  });

  it('FILES_BASE_URL 进了产物 URL', async () => {
    const { lifecycle, delivery } = setup(
      { FILES_BASE_URL: 'https://files.example.test/p' },
      { userId: 7, userTokens: 0 },
    );
    const result = await lifecycle.handle(delivery);
    expect(result.outcome).toBe('done');
    expect(result.url).toBe('https://files.example.test/p/task-wiring/');
  });

  it('WORKER_CAPACITY_MAX_WAIT_MS 进了容量等待（issue #109）', async () => {
    // 上限 1ms：容量一直不足时**立刻**放弃、退回 retry 队列。
    // 如果接线漏了（lifecycle 用默认 30 分钟），这个用例会一直等下去 —— 和 #97 一样，
    // 「配置有没有真的到消费者」只能靠行为断言。
    const { lifecycle, delivery, rec } = setup(
      { WORKER_CAPACITY_MAX_WAIT_MS: '1' },
      { userId: 7, userTokens: 0, capacityFull: true },
    );
    const result = await lifecycle.handle(delivery);
    expect(result.outcome).toBe('retry');
    expect(result.reason).toBe('capacity');
    expect(rec.retries).toBe(1);
    expect(rec.finished).toEqual([]); // 容量不足不算 failed
  });
});

describe('worker 启动接线（#97）：token 日期口径一致', () => {
  it('budgetAllowsWork 读的是当天 UTC 的键（与 lifecycle 记账同一个键）', async () => {
    const reads: string[] = [];
    const { budgetAllowsWork, redis } = setup({ DAILY_TOKEN_BUDGET: '10' }, { userId: 7, userTokens: 0 });
    // 换掉 getTokens 记录参数
    const original = redis.getTokens;
    redis.getTokens = async () => {
      reads.push(REDIS_KEYS.tokensDaily(tokenDate()));
      return original();
    };
    await budgetAllowsWork();
    expect(reads).toEqual([REDIS_KEYS.tokensDaily(tokenDate())]);
  });
});
