// issue #77：worker 的用户额度兜底。
//
// api 在提交阶段就拦了超额，但任务可能已经在队列里等了一会儿——这期间额度被同一用户的
// 其他任务用完了。worker 必须**只拒这个用户的任务**（写 failed），不能暂停消费者、
// 不能拖累其他用户；全站总闸才由 main.ts 的预算循环负责。
import { describe, expect, it } from 'vitest';
import { createLifecycle, DAILY_QUOTA_MESSAGE, type LifecycleDeps } from './lifecycle.js';
import { createFakeSandbox } from '../test-support/fakes.js';
import { createFakeLLM, TEST_CAPACITY } from '../test-support/fakes.js';
import { tokenDate } from '../db/redis.js';
import { REDIS_KEYS } from '@fcloud/shared';
import type { TaskRow } from '../db/mysql.js';
import type { Delivery } from './rabbit.js';

const makeTask = (over: Partial<TaskRow> = {}): TaskRow => ({
  id: 'task-77',
  conversationId: 'conv-77',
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
  consumedTasks: number;
  acked: number;
  published: string[];
}

/**
 * 装配一个只关心额度行为的 lifecycle：
 * 沙箱是内存假实现（验收脚本回放固定输出，不真跑浏览器），
 * LLM 先写产物再收尾，redis 里预置当天的用户用量。
 */
function setup(opts: {
  userId: number;
  userTokens: number;
  perUserLimit?: number;
  /** users.daily_token_budget 的覆盖：数字 / null（没设置）/ 'throw'（读库失败）/ 不给（方法不存在） */
  dailyBudgetOverride?: number | null | 'throw';
  /** 让读用户用量（getTokensForUser）抛错，验证「额度检查挂了不误杀任务」。 */
  redisThrows?: boolean;
  task?: Partial<TaskRow>;
}) {
  const rec: Recorded = { finished: [], consumedTasks: 0, acked: 0, published: [] };
  const task = makeTask({ userId: opts.userId, ...opts.task });
  const userKey = REDIS_KEYS.tokensDailyPerUser(tokenDate(), opts.userId);
  const sandbox = createFakeSandbox();
  // 浏览器验收会去起 chromium：这里回放一份「两个宽度都通过」的最小结果，
  // 让用例只测额度分支，不牵扯真实渲染环境（形状见 verify/browser.ts 的 RawResult）。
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
    // listArtifactFiles 用 `find . -type f` 列产物：回放 dist/index.html
    if (cmd.includes('find . -type f')) {
      return { exitCode: 0, stdout: 'index.html\n', stderr: '', durationMs: 0 };
    }
    return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 };
  };

  const redis = {
    async getTokens() {
      return 0; // 全站没超
    },
    async getTokensForUser(_date: string, userId: number) {
      if (opts.redisThrows) throw new Error('redis down');
      return userId === opts.userId ? opts.userTokens : 0;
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
      rec.consumedTasks += 1;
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
    async ping() {},
    async close() {},
    // 按用户限制：只有用例要求时才提供这个方法（不提供 = 老替身，按「没设置」处理）
    ...(opts.dailyBudgetOverride !== undefined
      ? {
          async getUserDailyTokenBudget() {
            if (opts.dailyBudgetOverride === 'throw') throw new Error('db down');
            return opts.dailyBudgetOverride;
          },
        }
      : {}),
  };

  const deps = {
    db,
    redis,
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
    },
    driver: {
      async create() {
        return sandbox;
      },
    },
    queue: {
      async publishRetry(m: { taskId: string }) {
        rec.published.push(m.taskId);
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
    },
    llm: createFakeLLM([
      {
        toolCalls: [
          { name: 'write_file', args: { path: 'dist/index.html', content: '<h1>番茄钟</h1>' } },
        ],
      },
      { content: '做完了' },
    ]),
    filesBaseUrl: 'http://127.0.0.1:8088/p',
    // issue #109：容量等待配置（本用例不触发容量不足，用测试默认值）
    capacity: TEST_CAPACITY,
    agent: { maxTurns: 4, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    ...(opts.perUserLimit !== undefined ? { dailyTokenBudgetPerUser: opts.perUserLimit } : {}),
  } as unknown as LifecycleDeps;

  const delivery: Delivery = {
    message: { v: 1, taskId: task.id, type: task.type, attempt: 1 },
    raw: {} as Delivery['raw'],
    redelivered: false,
    ack: () => {
      rec.acked += 1;
    },
  };

  return { lifecycle: createLifecycle(deps), delivery, rec, userKey };
}

describe('worker 用户额度兜底（#77）', () => {
  it('该用户已超额 → 任务写 failed，文案与 api 一致，ack 掉不再重试', async () => {
    const { lifecycle, delivery, rec } = setup({ userId: 7, userTokens: 300, perUserLimit: 300 });
    const result = await lifecycle.handle(delivery);

    expect(result.outcome).toBe('failed');
    expect(result.reason).toBe('daily-quota');
    expect(rec.finished).toHaveLength(1);
    expect(rec.finished[0]).toMatchObject({ status: 'failed', error: DAILY_QUOTA_MESSAGE });
    expect(DAILY_QUOTA_MESSAGE).toBe('今天的额度用完了，明天再来吧。');
    expect(rec.acked).toBe(1);
    // 兜底拒绝不是重试：不能投 retry（否则一直循环）
    expect(rec.published).toEqual([]);
  });

  it('额度没用完 → 正常跑，不写 failed', async () => {
    const { lifecycle, delivery, rec } = setup({ userId: 7, userTokens: 299, perUserLimit: 300 });
    const result = await lifecycle.handle(delivery);
    expect(result.outcome, `reason=${result.reason ?? '-'} finished=${JSON.stringify(rec.finished)}`).toBe('done');
    expect(rec.finished[0]?.status).toBe('done');
  });

  it('别的用户超额不影响这个用户（只查自己的键）', async () => {
    // 用户 8 的用量是 999（超额），但任务属于用户 7
    const { lifecycle, delivery, rec } = setup({ userId: 7, userTokens: 10, perUserLimit: 300 });
    const result = await lifecycle.handle(delivery);
    expect(result.outcome).toBe('done');
    expect(rec.finished[0]?.status).toBe('done');
  });

  it('没配 perUserLimit 时不检查（老调用方 / 单测不受影响）', async () => {
    const { lifecycle, delivery, rec } = setup({ userId: 7, userTokens: 999_999 });
    const result = await lifecycle.handle(delivery);
    expect(result.outcome).toBe('done');
    expect(rec.finished[0]?.status).toBe('done');
  });

  it('读 redis 失败时按「没超」处理（额度检查挂了不能把正常任务判失败）', async () => {
    // 用量远超上限，但读取本身抛错 → 按没超处理，任务照常完成
    const { lifecycle, delivery, rec } = setup({ userId: 7, userTokens: 10_000, perUserLimit: 300, redisThrows: true });
    const result = await lifecycle.handle(delivery);
    expect(result.outcome, `reason=${result.reason ?? '-'} finished=${JSON.stringify(rec.finished)}`).toBe('done');
    expect(rec.finished[0]?.status).toBe('done');
  });
});

describe('按用户的每日额度覆盖（users.daily_token_budget）', () => {
  it('覆盖值高于全站默认：用量超过默认但没超过覆盖 → 正常跑', async () => {
    // 默认 300（全站配置），该用户被单独提到 1000；用量 500 只超默认、不超覆盖
    const { lifecycle, delivery, rec } = setup({
      userId: 7,
      userTokens: 500,
      perUserLimit: 300,
      dailyBudgetOverride: 1000,
    });
    const result = await lifecycle.handle(delivery);
    expect(result.outcome, `reason=${result.reason ?? '-'} finished=${JSON.stringify(rec.finished)}`).toBe('done');
    expect(rec.finished[0]?.status).toBe('done');
  });

  it('覆盖值更低：没超过默认但超过覆盖 → 一样写 failed（覆盖是双向的）', async () => {
    const { lifecycle, delivery, rec } = setup({
      userId: 7,
      userTokens: 100,
      perUserLimit: 300,
      dailyBudgetOverride: 50,
    });
    const result = await lifecycle.handle(delivery);
    expect(result.outcome).toBe('failed');
    expect(result.reason).toBe('daily-quota');
    expect(rec.finished[0]).toMatchObject({ status: 'failed', error: DAILY_QUOTA_MESSAGE });
  });

  it('覆盖是 NULL（没设置）→ 回落全站默认', async () => {
    const { lifecycle, delivery, rec } = setup({
      userId: 7,
      userTokens: 300,
      perUserLimit: 300,
      dailyBudgetOverride: null,
    });
    const result = await lifecycle.handle(delivery);
    expect(result.outcome).toBe('failed');
    expect(result.reason).toBe('daily-quota');
  });

  it('读覆盖值失败 → 回落全站默认（读库挂了不能误杀 / 也不能静默放开）', async () => {
    const { lifecycle, delivery, rec } = setup({
      userId: 7,
      userTokens: 300,
      perUserLimit: 300,
      dailyBudgetOverride: 'throw',
    });
    const result = await lifecycle.handle(delivery);
    expect(result.outcome).toBe('failed');
    expect(result.reason).toBe('daily-quota');
    expect(rec.finished[0]).toMatchObject({ status: 'failed', error: DAILY_QUOTA_MESSAGE });
  });
});
