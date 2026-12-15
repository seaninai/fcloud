// 3.12.0：长任务不丢活 —— lifecycle 层：没有产物时保存进度 + 交接摘要 + 可操作的失败提示；
// broker 重投接管时告诉 agent 工作区是中断前的检查点。
import { describe, expect, it } from 'vitest';
import type { Sandbox } from '@fcloud/shared';
import type { Db, TaskRow } from '../db/mysql.js';
import type { RedisClient } from '../db/redis.js';
import type { ObjectStore } from '../storage/s3.js';
import type { Delivery, QueueClient } from './rabbit.js';
import { TAKEOVER_PROMPT_NOTE, createLifecycle, describeMissingArtifact, type LifecycleDeps } from './lifecycle.js';
import { TEST_CAPACITY } from '../test-support/fakes.js';
import type { LLMClient, LLMRequest } from '../llm/types.js';

const row: TaskRow = {
  id: 'task-1',
  conversationId: 'conv-1',
  userId: 1,
  type: 'docx',
  status: 'queued',
  prompt: '做一份碳核算计算书',
  url: null,
  error: null,
  handoff: null,
  attempt: 1,
  tokensIn: 0,
  tokensOut: 0,
};

function fakeDb() {
  const finished: Array<Parameters<Db['finishTask']>[0]> = [];
  const messages: Array<Parameters<Db['insertMessage']>[0]> = [];
  const db = {
    async getTask() { return row; },
    async isTerminal() { return false; },
    async markRunning() { return true; },
    async markVerifying() {},
    async requeueTask() {},
    async finishTask(opts: Parameters<Db['finishTask']>[0]) { finished.push(opts); },
    async getHistory() { return []; },
    async insertMessage(opts: Parameters<Db['insertMessage']>[0]) { messages.push(opts); },
    async insertArtifact() {},
    async touchConversation() {},
    async getUserProfileInputs() { return null; },
    async insertTaskOp() {},
    async ping() {},
    async close() {},
  } as unknown as Db;
  return { db, finished, messages };
}

const fakeRedis = {
  async publishProgress() {},
  async isCanceled() { return false; },
  async setCanceled() {},
  async decrRunning() {},
  async addTokens() { return 0; },
  async getTokens() { return 0; },
  async ping() {},
  async close() {},
} as unknown as RedisClient;

function fakeStore(opts: { restored?: boolean; archiveFails?: boolean } = {}) {
  const archives: string[] = [];
  const store: ObjectStore = {
    async uploadDir() { return []; },
    async get() { return null; },
    async put() {},
    async uploadSourceArchive(_s, { conversationId }) {
      if (opts.archiveFails) throw new Error('s3 down');
      archives.push(conversationId);
      return { key: `${conversationId}.tar.gz`, size: 123 };
    },
    async restoreSourceArchive() { return opts.restored ?? false; },
    close() {},
  };
  return { store, archives };
}

/** 工作区里没有 dist 产物的沙箱（find 返回空）。 */
function emptySandbox(): Sandbox {
  return {
    id: 'sbx-1',
    async exec() { return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 }; },
    async writeFile() {},
    async readFile() { return new Uint8Array(); },
    async putArchive() {},
    async getArchive() { return new Uint8Array(); },
    async destroy() {},
  } as unknown as Sandbox;
}

/** 永远只发探查命令、从不生成文件的模型（事故里的样子）。 */
function probingLLM(requests: LLMRequest[]): LLMClient {
  return {
    async complete(req) {
      requests.push({ ...req, messages: [...req.messages] });
      if (!req.tools?.length) return { content: '', finishReason: 'stop', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } } as never;
      return {
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [{ id: `c${requests.length}`, type: 'function', function: { name: 'exec', arguments: JSON.stringify({ command: 'node -e 1' }) } }],
        usage: { promptTokens: 1, completionTokens: 1 },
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
  async queueDepth() { return 0; },
  onDisconnect() {},
  async close() {},
} as unknown as QueueClient;

function setup(opts: { store: ObjectStore; llm: LLMClient }) {
  const { db, finished, messages } = fakeDb();
  const deps: LifecycleDeps = {
    db,
    redis: fakeRedis,
    store: opts.store,
    driver: { async create() { return emptySandbox(); } },
    capacity: TEST_CAPACITY,
    queue: fakeQueue,
    llm: opts.llm,
    filesBaseUrl: 'http://127.0.0.1:8088/p',
    agent: { maxTurns: 2, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    logger: { info() {}, warn() {}, error() {} },
  };
  return { lifecycle: createLifecycle(deps), finished, messages };
}

const delivery = (redelivered = false): Delivery => ({
  message: { v: 1, taskId: 'task-1', type: 'docx', attempt: 1 },
  raw: {} as Delivery['raw'],
  redelivered,
  ack() {},
});

describe('没有产物时保存进度（3.12.0）', () => {
  it('到上限仍没有 .docx：归档工作区、写交接摘要，失败提示告诉用户回复「继续」', async () => {
    const { store, archives } = fakeStore();
    const { lifecycle, finished, messages } = setup({ store, llm: probingLLM([]) });
    const res = await lifecycle.handle(delivery());
    expect(res.outcome).toBe('failed');
    expect(archives).toEqual(['conv-1']);
    const fin = finished.at(-1)!;
    expect(fin.status).toBe('failed');
    expect(fin.error).toContain('回复「继续」');
    expect(fin.error).toContain('轮数上限');
    expect(fin.handoff).toContain('被时限打断');
    // 对话模型看得到的 summary 也要说清楚（它看不到 error）
    const summary = JSON.stringify(messages.at(-1)?.content ?? {});
    expect(summary).toContain('继续');
  });

  it('归档失败时不承诺「进度已保存」', async () => {
    const { store } = fakeStore({ archiveFails: true });
    const { lifecycle, finished } = setup({ store, llm: probingLLM([]) });
    await lifecycle.handle(delivery());
    expect(finished.at(-1)!.error).not.toContain('继续');
  });
});

describe('重投接管（3.12.0）', () => {
  it('从检查点恢复出工作区时，提示 agent 在已有文件上接着做', async () => {
    const { store } = fakeStore({ restored: true });
    const requests: LLMRequest[] = [];
    const { lifecycle } = setup({ store, llm: probingLLM(requests) });
    await lifecycle.handle(delivery(true));
    const firstUser = requests[0]!.messages.filter((m) => m.role === 'user').at(-1)!;
    expect(String(firstUser.content)).toContain(TAKEOVER_PROMPT_NOTE.trim());
  });

  it('普通投递不加这段说明', async () => {
    const { store } = fakeStore({ restored: true });
    const requests: LLMRequest[] = [];
    const { lifecycle } = setup({ store, llm: probingLLM(requests) });
    await lifecycle.handle(delivery(false));
    const firstUser = requests[0]!.messages.filter((m) => m.role === 'user').at(-1)!;
    expect(String(firstUser.content)).not.toContain('worker 重启');
  });
});

describe('describeMissingArtifact', () => {
  it('非时限原因：保留原始原因，归档成功才加「继续」', () => {
    const a = describeMissingArtifact({ reason: '产物目录里没有 X', label: 'X', stopReason: 'final', saved: true });
    expect(a.error).toContain('产物目录里没有 X');
    expect(a.error).toContain('继续');
    expect(a.summary).toBe('');
    const b = describeMissingArtifact({ reason: '产物目录里没有 X', label: 'X', stopReason: 'final', saved: false });
    expect(b.error).toBe('产物目录里没有 X');
  });
  it('时长上限：说清原因 + 下一步', () => {
    const a = describeMissingArtifact({ reason: 'r', label: 'Word 文档（.docx）', stopReason: 'duration-budget', saved: true });
    expect(a.error).toBe('到了本次执行的时长上限，Word 文档（.docx）还没生成出来。进度已保存，回复「继续」会从断点接着做。');
    expect(a.summary).toContain('继续');
  });
});
