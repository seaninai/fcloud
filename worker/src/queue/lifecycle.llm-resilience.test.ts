// 3.15.9 任务层：模型致命错误（额度 / 鉴权）、熔断暂停、出错重试前存检查点并让 agent「接着做」。
import { describe, expect, it, vi } from 'vitest';
import type { Sandbox, TaskMessage } from '@fcloud/shared';
import type { Db, TaskRow } from '../db/mysql.js';
import type { RedisClient } from '../db/redis.js';
import type { ObjectStore } from '../storage/s3.js';
import type { Delivery, QueueClient } from './rabbit.js';
import { RESUME_PROMPT_NOTE, createLifecycle, type LifecycleDeps } from './lifecycle.js';
import { TEST_CAPACITY } from '../test-support/fakes.js';
import { LLMHttpError, contentText, type LLMClient, type LLMRequest } from '../llm/types.js';
import type { BreakerDecision, LlmBreaker } from '../llm/breaker.js';

const row: TaskRow = {
  id: 'task-1',
  conversationId: 'conv-1',
  userId: 1,
  type: 'docx',
  status: 'queued',
  prompt: '做一份报告',
  url: null,
  error: null,
  handoff: null,
  attempt: 1,
  tokensIn: 0,
  tokensOut: 0,
};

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

function sandbox(): Sandbox {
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

function breakerWith(decision: BreakerDecision) {
  return {
    check: vi.fn(async () => decision),
    trip: vi.fn(async () => undefined),
    recordSuccess: vi.fn(async () => undefined),
    endProbe: vi.fn(async () => undefined),
    status: vi.fn(async () => null),
  } satisfies LlmBreaker;
}

const throwing = (error: Error): LLMClient => ({ async complete() { throw error; } });

function setup(opts: { llm: LLMClient; breaker?: LlmBreaker; restored?: boolean; maxPauseMs?: number }) {
  const finished: Array<Parameters<Db['finishTask']>[0]> = [];
  const retries: TaskMessage[] = [];
  const archives: string[] = [];
  const created = vi.fn(async () => sandbox());
  const requeue = vi.fn(async () => undefined);
  const db = {
    async getTask() { return row; },
    async isTerminal() { return false; },
    async markRunning() { return true; },
    async markVerifying() {},
    requeueTask: requeue,
    async finishTask(o: Parameters<Db['finishTask']>[0]) { finished.push(o); },
    async getHistory() { return []; },
    async insertMessage() {},
    async insertArtifact() {},
    async touchConversation() {},
    async getUserProfileInputs() { return null; },
    async insertTaskOp() {},
    async ping() {},
    async close() {},
  } as unknown as Db;
  const store: ObjectStore = {
    async uploadDir() { return []; },
    async get() { return null; },
    async put() {},
    async uploadSourceArchive(_s, { conversationId }) { archives.push(conversationId); return { key: 'k', size: 1 }; },
    async restoreSourceArchive() { return opts.restored ?? false; },
    close() {},
  };
  const queue = {
    async publishRetry(m: TaskMessage) { retries.push(m); },
    async publishTask() {},
  } as unknown as QueueClient;
  const deps: LifecycleDeps = {
    db,
    redis: fakeRedis,
    store,
    driver: { create: created },
    capacity: TEST_CAPACITY,
    queue,
    llm: opts.llm,
    filesBaseUrl: 'http://127.0.0.1:8088/p',
    agent: { maxTurns: 1, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    logger: { info() {}, warn() {}, error() {} },
    ...(opts.breaker ? { llmBreaker: opts.breaker } : {}),
    ...(opts.maxPauseMs !== undefined ? { llmBreakerMaxPauseMs: opts.maxPauseMs } : {}),
  };
  return { lifecycle: createLifecycle(deps), finished, retries, archives, created, requeue };
}

const delivery = (extra: Partial<TaskMessage> = {}) => {
  const ack = vi.fn();
  const d: Delivery = { message: { v: 1, taskId: 'task-1', type: 'docx', attempt: 1, ...extra }, raw: {} as Delivery['raw'], redelivered: false, ack };
  return { d, ack };
};

describe('3.15.9 熔断暂停：任务入口', () => {
  it('熔断中：不建沙箱、不调模型，原样放回队列，不消耗重试次数', async () => {
    const breaker = breakerWith({ allow: false, reason: 'quota', retryInMs: 30_000 });
    const s = setup({ llm: throwing(new Error('不该被调用')), breaker });
    const { d, ack } = delivery();
    const res = await s.lifecycle.handle(d);
    expect(res).toMatchObject({ outcome: 'retry', reason: 'llm-breaker' });
    expect(s.created).not.toHaveBeenCalled();
    expect(s.requeue).toHaveBeenCalledTimes(1);
    expect(s.retries).toHaveLength(1);
    expect(s.retries[0]).toMatchObject({ attempt: 1, pausedSince: expect.any(Number) });
    expect(s.finished).toHaveLength(0);
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it('暂停超过上限：判失败，给出能看懂的原因', async () => {
    const breaker = breakerWith({ allow: false, reason: 'quota', retryInMs: 30_000 });
    const s = setup({ llm: throwing(new Error('x')), breaker, maxPauseMs: 1000 });
    const { d } = delivery({ pausedSince: Date.now() - 5000 });
    const res = await s.lifecycle.handle(d);
    expect(res).toMatchObject({ outcome: 'failed', reason: 'llm-breaker-expired' });
    expect(s.finished[0]).toMatchObject({ status: 'failed' });
    expect(String(s.finished[0]!.error)).toContain('AI 服务额度不足');
    expect(s.retries).toHaveLength(0);
  });

  it('半开探测任务：结束时交还探测租约', async () => {
    const breaker = breakerWith({ allow: true, probe: true });
    const s = setup({ llm: throwing(new Error('boom')), breaker });
    await s.lifecycle.handle(delivery().d);
    expect(breaker.endProbe).toHaveBeenCalledTimes(1);
  });
});

describe('3.15.9 执行中遇到致命模型错误', () => {
  it('有熔断器：先存检查点，再放回队列（resume + pausedSince），不判失败', async () => {
    const breaker = breakerWith({ allow: true, probe: false });
    const s = setup({ llm: throwing(new LLMHttpError(402, 'LLM 请求失败 HTTP 402: insufficient_quota')), breaker });
    const res = await s.lifecycle.handle(delivery().d);
    expect(res).toMatchObject({ outcome: 'retry', reason: 'llm-breaker' });
    expect(s.archives).toEqual(['conv-1']);
    expect(s.retries[0]).toMatchObject({ attempt: 1, resume: true, pausedSince: expect.any(Number) });
    expect(s.finished).toHaveLength(0);
  });

  it('没有熔断器：立刻失败（不再白跑 3 次），提示一句人话', async () => {
    const s = setup({ llm: throwing(new LLMHttpError(401, 'LLM 请求失败 HTTP 401: invalid api key')) });
    const res = await s.lifecycle.handle(delivery().d);
    expect(res).toMatchObject({ outcome: 'failed', reason: 'llm-auth' });
    expect(s.retries).toHaveLength(0);
    expect(String(s.finished[0]!.error)).toContain('AI 服务鉴权失败');
    expect(String(s.finished[0]!.error)).not.toContain('invalid api key');
  });
});

describe('3.15.9 出错重试：先存检查点，新沙箱里接着做', () => {
  it('请求层重试用完的 503：存检查点，下一次执行带 resume', async () => {
    const s = setup({ llm: throwing(new LLMHttpError(503, 'LLM 请求失败 HTTP 503: upstream')) });
    const res = await s.lifecycle.handle(delivery().d);
    expect(res).toMatchObject({ outcome: 'retry' });
    expect(s.archives).toEqual(['conv-1']);
    expect(s.retries[0]).toMatchObject({ attempt: 2, resume: true });
  });

  it('最后一次也失败：错误给人话，不是 HTTP 原文', async () => {
    const s = setup({ llm: throwing(new LLMHttpError(503, 'LLM 请求失败 HTTP 503: {"error":"upstream"}')) });
    await s.lifecycle.handle(delivery({ attempt: 3 }).d);
    expect(s.finished[0]!.error).toBe('AI 服务暂时不可用，自动重试后仍未恢复');
  });

  it('resume 消息 + 恢复出工作区：告诉 agent 接着上次做', async () => {
    const seen: LLMRequest[] = [];
    const llm: LLMClient = {
      async complete(req) {
        seen.push(req);
        return { content: '好的', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 }, finishReason: 'stop' };
      },
    };
    const s = setup({ llm, restored: true });
    await s.lifecycle.handle(delivery({ attempt: 2, resume: true }).d);
    const firstUser = seen[0]!.messages.find((m) => m.role === 'user');
    expect(contentText(firstUser?.content as string)).toContain(RESUME_PROMPT_NOTE.trim());
  });

  it('普通的第一次执行（没有 resume）：不加这段说明', async () => {
    const seen: LLMRequest[] = [];
    const llm: LLMClient = {
      async complete(req) {
        seen.push(req);
        return { content: '好的', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 }, finishReason: 'stop' };
      },
    };
    const s = setup({ llm, restored: true });
    await s.lifecycle.handle(delivery().d);
    const firstUser = seen[0]!.messages.find((m) => m.role === 'user');
    expect(contentText(firstUser?.content as string)).not.toContain('模型服务异常');
  });
});
