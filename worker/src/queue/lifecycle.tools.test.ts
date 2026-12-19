// issue #114 审查意见：工具清单按任务类型给 —— render_video 只给视频任务。
//
// 纯函数 toolsForTask 的单测在 tools/render-video.test.ts；这里断言**接线**：
// lifecycle 真的把它传给了 runAgent，落到模型的请求 schemas 里就是对的
// （#97 的教训：只测函数不测接线，漏传参数测不出来）。
import { describe, expect, it } from 'vitest';
import { createLifecycle, type LifecycleDeps } from './lifecycle.js';
import { createFakeLLM, createFakeSandbox, TEST_CAPACITY } from '../test-support/fakes.js';
import type { TaskRow } from '../db/mysql.js';
import type { Delivery } from './rabbit.js';

function makeTask(type: TaskRow['type']): TaskRow {
  return {
    id: `task-tools-${type}`,
    conversationId: `conv-${type}`,
    userId: 1,
    type,
    status: 'queued',
    prompt: '做一个东西',
    url: null,
    error: null,
    handoff: null,
    attempt: 1,
    tokensIn: 0,
    tokensOut: 0,
  };
}

/** 跑一次 lifecycle，返回假模型收到的第一次请求（工具清单就在里面）。 */
async function toolsSeenByModel(type: TaskRow['type']): Promise<string[]> {
  const task = makeTask(type);
  const sandbox = createFakeSandbox();
  // 假模型只回一句结论就收尾：任务成败无所谓，这里只关心第一次请求带了哪些 tools
  const llm = createFakeLLM([{ content: '做完了' }]);

  const redis = {
    async getTokens() { return 0; },
    async getTokensForUser() { return 0; },
    async addTokens() { return 0; },
    async addTokensForUser() { return 0; },
    async isCanceled() { return false; },
    async decrRunning() {},
    async publishProgress() {},
    async setCanceled() {},
    async ping() {},
    async close() {},
  };
  const db = {
    async getTask() { return task; },
    async isTerminal() { return false; },
    async markRunning() { return true; },
    async markVerifying() {},
    async requeueTask() {},
    async finishTask() {},
    async getHistory() { return []; },
    async insertMessage() {},
    async insertArtifact() {},
    async touchConversation() {},
    async ping() {},
    async close() {},
  };
  const deps = {
    db,
    redis,
    store: {
      async restoreSourceArchive() { return false; },
      async uploadDir() { return []; },
      async uploadSourceArchive() { return { key: 'k', size: 1 }; },
      async get() { return null; },
      async put() {},
      close() {},
    },
    driver: { async create() { return sandbox; } },
    queue: {
      async publishRetry() {},
      async publishTask() {},
      async assertQueues() {},
      async consume() {},
      async cancelConsumers() {},
      async queueDepth() { return 0; },
      onDisconnect() {},
      async close() {},
    },
    llm,
    filesBaseUrl: 'http://127.0.0.1:8088/p',
    capacity: TEST_CAPACITY,
    agent: { maxTurns: 2, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
  } as unknown as LifecycleDeps;

  const delivery: Delivery = {
    message: { v: 1, taskId: task.id, type: task.type, attempt: 1 },
    raw: {} as Delivery['raw'],
    redelivered: false,
    ack() {},
  };

  await createLifecycle(deps).handle(delivery);
  const first = llm.requests[0];
  expect(first, '假模型没有收到请求').toBeDefined();
  return first!.toolNames;
}

describe('lifecycle 按任务类型传工具清单（issue #114 审查意见）', () => {
  it('视频任务：模型请求里有 render_video', async () => {
    expect(await toolsSeenByModel('video')).toContain('render_video');
  });

  it.each(['site', 'slides', 'review', 'docx', 'xlsx'] as const)('%s 任务：请求里没有 render_video，带 11 个通用工具（含联网 + review_diff + grep_log + apply_design）', async (type) => {
    const names = await toolsSeenByModel(type);
    expect(names).toEqual(['read_file', 'write_file', 'edit_file', 'list_dir', 'grep', 'grep_log', 'exec', 'apply_design', 'web_fetch', 'web_search', 'review_diff']);
    expect(names).not.toContain('render_video');
  });
});
