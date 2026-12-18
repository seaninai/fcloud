// `GET /api/tasks/:id/metrics` 的单测：轮数 / 工具调用解析、验收汇总、耗时口径、鉴权。
//
// 不依赖真 MySQL / Redis：鉴权和任务归属用最小替身，两个 SQL 查询的返回由替身决定。
// 重点是这三件事：
//   1. 轮数只认「第 N 轮：思考中」这条 step，别的 step 标题不能算成轮数；
//   2. 工具调用只数 `kind: 'tool'`，且进度日志满 500 条时 `truncated` 必须为 true；
//   3. **别人的任务 id 一律 404**（不是 403），未登录 401。
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { registerAuthRoutes } from './auth.js';
import {
  buildTaskMetrics,
  parseTurnStats,
  readTaskResult,
  registerTaskMetricsRoutes,
  summarizeVerify,
} from './task-metrics.js';
import type { Task } from '@fcloud/shared';

const TASK_ID = '01jf3k8m2q7v9w0x4y5z6a7b8c';
const OTHER_TASK_ID = '01jf3k8m2q7v9w0x4y5z6a7b8d';
const CONVERSATION_ID = '01jf3k8m2q7v9w0x4y5z6a7b8e';

/** 一条进度事件（worker 写的形状）。 */
function event(kind: string, data: unknown, opts: { taskId?: string; seq?: number } = {}): string {
  return JSON.stringify({
    v: 1,
    taskId: opts.taskId ?? TASK_ID,
    seq: opts.seq ?? 1,
    ts: '2026-12-18T00:00:00.000Z',
    kind,
    data,
  });
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    conversationId: CONVERSATION_ID,
    type: 'site',
    status: 'done',
    prompt: '做一个番茄钟',
    url: 'https://files.example.test/01jf3k8m2q7v9w0x4y5z6a7b8c/',
    error: null,
    attempt: 1,
    tokensIn: 150_000,
    tokensOut: 3_000,
    createdAt: '2026-12-18T00:00:00.000Z',
    startedAt: '2026-12-18T00:00:05.000Z',
    finishedAt: '2026-12-18T00:02:05.000Z',
    ...over,
  };
}

describe('parseTurnStats：轮数与工具调用', () => {
  it('按「第 N 轮：思考中」取最大轮数，工具事件计条数', () => {
    const lines = [
      event('status', { status: 'running' }, { seq: 1 }),
      event('step', { title: '第 1 轮：思考中' }, { seq: 2 }),
      event('tool', { name: 'write_file', summary: '写 index.html', ok: true, durationMs: 12 }, { seq: 3 }),
      event('step', { title: '第 2 轮：思考中' }, { seq: 4 }),
      event('tool', { name: 'exec', summary: 'npm run build', ok: true, durationMs: 900 }, { seq: 5 }),
      event('tool', { name: 'verify.desktop.console', summary: '无报错', ok: true, durationMs: 30 }, { seq: 6 }),
      event('step', { title: '第 3 轮：思考中' }, { seq: 7 }),
      event('done', { status: 'done', url: null }, { seq: 8 }),
    ];
    expect(parseTurnStats(lines, TASK_ID)).toEqual({
      turns: 3,
      toolCalls: 3,
      sampledEvents: 8,
      truncated: false,
    });
  });

  it('其它 step 标题不算成轮数', () => {
    const lines = [
      event('step', { title: '正在写 index.html' }),
      event('step', { title: '调用工具 write_file' }),
      event('step', { title: '上下文压缩' }),
      event('step', { title: '第 2 轮：思考中' }),
      event('step', { title: '收尾：整理结论' }),
    ];
    expect(parseTurnStats(lines, TASK_ID).turns).toBe(2);
  });

  it('乱序到达时取最大值（重放顺序不保证递增）', () => {
    const lines = [
      event('step', { title: '第 4 轮：思考中' }, { seq: 9 }),
      event('step', { title: '第 2 轮：思考中' }, { seq: 3 }),
    ];
    expect(parseTurnStats(lines, TASK_ID).turns).toBe(4);
  });

  it('别的任务的事件不计入（防串流）', () => {
    const lines = [
      event('step', { title: '第 7 轮：思考中' }, { taskId: OTHER_TASK_ID }),
      event('tool', { name: 'exec' }, { taskId: OTHER_TASK_ID }),
      event('step', { title: '第 1 轮：思考中' }),
    ];
    expect(parseTurnStats(lines, TASK_ID)).toMatchObject({ turns: 1, toolCalls: 0, sampledEvents: 1 });
  });

  it('坏 JSON / 空行 / 非对象一律跳过，不抛错', () => {
    const lines = ['not json', '', '[]', 'null', '{}', event('step', { title: '第 1 轮：思考中' })];
    expect(parseTurnStats(lines, TASK_ID)).toMatchObject({ turns: 1, sampledEvents: 1 });
  });

  it('没有进度事件的旧任务：全 0', () => {
    expect(parseTurnStats([], TASK_ID)).toEqual({ turns: 0, toolCalls: 0, sampledEvents: 0, truncated: false });
  });

  it('读满 500 条时 truncated 为 true（toolCalls 只是下限）', () => {
    const full = Array.from({ length: 500 }, () => event('tool', { name: 'exec' }));
    expect(parseTurnStats(full, TASK_ID).truncated).toBe(true);
    expect(parseTurnStats(full.slice(0, 499), TASK_ID).truncated).toBe(false);
  });
});

describe('readTaskResult / summarizeVerify', () => {
  it('task_result 的 checks 与 screenshots 原样转出', () => {
    const result = readTaskResult({
      type: 'task_result',
      taskId: TASK_ID,
      status: 'done',
      url: 'https://files.example.test/x/',
      summary: '做好了',
      checks: [{ name: 'verify.desktop.console', ok: true }, { name: 'verify.desktop.overflow', ok: false, detail: '溢出 12px' }],
      screenshots: ['https://files.example.test/x/shot.png'],
    });
    expect(result).toMatchObject({ status: 'done', screenshots: ['https://files.example.test/x/shot.png'] });
    expect(summarizeVerify(result)).toEqual({
      status: 'done',
      summary: '做好了',
      checks: [{ name: 'verify.desktop.console', ok: true }, { name: 'verify.desktop.overflow', ok: false, detail: '溢出 12px' }],
      screenshots: ['https://files.example.test/x/shot.png'],
      verified: false,
    });
  });

  it('不是 task_result / 状态非法 → null', () => {
    expect(readTaskResult({ type: 'text', text: 'hi' })).toBeNull();
    expect(readTaskResult({ type: 'task_result', status: 'weird' })).toBeNull();
    expect(readTaskResult(null)).toBeNull();
    expect(readTaskResult('task_result')).toBeNull();
  });

  it('没有 check 时 verified 是 null（「没验」不是「验过了」）', () => {
    const result = readTaskResult({ type: 'task_result', status: 'done', summary: 'x' });
    expect(summarizeVerify(result).verified).toBeNull();
  });

  it('check 组里有坏条目就跳过，不影响其余', () => {
    const result = readTaskResult({
      type: 'task_result',
      status: 'done',
      checks: [{ name: 'ok.check', ok: true }, { name: 42, ok: true }, { name: 'no-bool', ok: 'yes' }, null],
    });
    expect(summarizeVerify(result).checks).toEqual([{ name: 'ok.check', ok: true }]);
    expect(summarizeVerify(result).verified).toBe(true);
  });
});

describe('buildTaskMetrics：耗时与终态', () => {
  it('已结束：用 startedAt → finishedAt', () => {
    const metrics = buildTaskMetrics({
      task: task(),
      lines: [event('step', { title: '第 2 轮：思考中' })],
      resultContent: null,
    });
    expect(metrics.durationMs).toBe(120_000);
    expect(metrics.finished).toBe(true);
    expect(metrics.turns).toBe(2);
    expect(metrics.tokensIn).toBe(150_000);
  });

  it('未结束：durationMs 算到现在（now 可注入）', () => {
    const metrics = buildTaskMetrics({
      task: task({ status: 'running', finishedAt: null }),
      lines: [],
      resultContent: null,
      now: Date.parse('2026-12-18T00:00:35.000Z'),
    });
    expect(metrics.finished).toBe(false);
    expect(metrics.durationMs).toBe(30_000);
  });

  it('没有 startedAt（还没开跑）：durationMs 是 null，不是 0', () => {
    const metrics = buildTaskMetrics({ task: task({ status: 'queued', startedAt: null, finishedAt: null }), lines: [], resultContent: null });
    expect(metrics.durationMs).toBeNull();
    expect(metrics.finished).toBe(false);
  });

  it('finishedAt 缺失但已是终态时不出现负数', () => {
    const metrics = buildTaskMetrics({
      task: task({ finishedAt: null }),
      lines: [],
      resultContent: null,
      now: Date.parse('2026-12-18T00:00:01.000Z'), // 比 startedAt 还早
    });
    expect(metrics.durationMs).toBe(0);
  });
});

// ---------- 路由：鉴权与归属 ----------

interface FakeDeps {
  userId: number;
  /** 任务属于谁；不匹配时 findOwnedTask 返回 undefined。 */
  ownerId: number;
  lines: string[];
  messages: unknown[];
  app: FastifyInstance;
  cookie: string;
}

const sessionKeys: string[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

/**
 * 起一个只挂了鉴权 + metrics 路由的应用。
 * `redis.get` 回会话、`lrange` 回进度日志；`mysql.execute` 按 SQL 分流：
 * users（鉴权）/ tasks（归属）/ messages（task_result）。
 */
async function start(opts: { ownerId: number; lines?: string[]; messages?: unknown[] }): Promise<FakeDeps> {
  const userId = 7;
  const token = randomBytes(32).toString('base64url');
  const key = `auth:sess:${token}`;
  sessionKeys.push(key);
  const store = new Map([[key, JSON.stringify({ userId, role: 'user' })]]);
  const lines = opts.lines ?? [];
  const messages = opts.messages ?? [];

  const redis = {
    async get(k: string) {
      return store.get(k) ?? null;
    },
    async lrange() {
      return lines;
    },
    async ping() {
      return 'PONG';
    },
    async set() {
      return 'OK';
    },
    async del() {
      return 1;
    },
    async eval() {
      return 1;
    },
    on() {},
    disconnect() {},
    duplicate() {
      return redis;
    },
  };

  const mysql = {
    async query() {
      return [[]];
    },
    async execute(sql: string, params?: unknown[]) {
      if (/FROM users/i.test(sql)) {
        return [[{ id: params?.[0], email: 'u@example.test', role: 'user', created_at: new Date() }]];
      }
      if (/FROM tasks/i.test(sql)) {
        // findOwnedTask：id + user_id 必须都对上才返回行
        if (params?.[0] !== TASK_ID || Number(params?.[1]) !== opts.ownerId) return [[]];
        return [[{
          id: TASK_ID, conversation_id: CONVERSATION_ID, type: 'site', status: 'done', prompt: 'p',
          url: null, error: null, attempt: 1, tokens_in: 1000, tokens_out: 100,
          sandbox_cpu_ms: null, sandbox_verify_cpu_ms: null, sandbox_mem_peak_bytes: null, sandbox_wall_ms: null,
          created_at: new Date('2026-12-18T00:00:00.000Z'),
          started_at: new Date('2026-12-18T00:00:05.000Z'),
          finished_at: new Date('2026-12-18T00:01:05.000Z'),
        }]];
      }
      if (/FROM messages/i.test(sql)) {
        return [messages.map((content) => ({ content: JSON.stringify(content) }))];
      }
      return [[]];
    },
    async end() {},
  };

  const app = buildApp(
    { mysql: async () => true, redis: async () => true, rabbitmq: async () => true },
  );
  apps.push(app);
  registerAuthRoutes(app, { mysql: mysql as never, redis: redis as never, cookieSecure: true });
  registerTaskMetricsRoutes(app, { mysql: mysql as never, redis: redis as never });
  return { userId, ownerId: opts.ownerId, lines, messages, app, cookie: `fc_sess=${token}` };
}

describe('GET /api/tasks/:id/metrics 鉴权与归属', () => {
  it('未登录 → 401', async () => {
    const deps = await start({ ownerId: 7 });
    const response = await deps.app.inject({ url: `/api/tasks/${TASK_ID}/metrics` });
    expect(response.statusCode).toBe(401);
  });

  it('自己的任务 → 200，带轮数 / 工具数 / token / 验收', async () => {
    const deps = await start({
      ownerId: 7,
      lines: [
        event('step', { title: '第 1 轮：思考中' }),
        event('tool', { name: 'write_file', summary: 'x', ok: true, durationMs: 1 }),
        event('step', { title: '第 2 轮：思考中' }),
        event('tool', { name: 'exec', summary: 'y', ok: true, durationMs: 2 }),
      ],
      messages: [
        { type: 'task_result', taskId: TASK_ID, status: 'done', summary: '好了', checks: [{ name: 'verify.desktop.console', ok: true }], screenshots: ['https://f.test/a.png'] },
      ],
    });
    const response = await deps.app.inject({ url: `/api/tasks/${TASK_ID}/metrics`, headers: { cookie: deps.cookie } });
    expect(response.statusCode, response.body).toBe(200);
    const { metrics } = response.json<{ metrics: Record<string, unknown> }>();
    expect(metrics).toMatchObject({
      taskId: TASK_ID, status: 'done', turns: 2, toolCalls: 2, tokensIn: 1000, tokensOut: 100,
      durationMs: 60_000, finished: true, truncated: false,
    });
    expect(metrics.verify).toMatchObject({ status: 'done', verified: true, screenshots: ['https://f.test/a.png'] });
  });

  it('别人的任务 → 404（不暴露 id 是否存在）', async () => {
    const deps = await start({ ownerId: 99 });
    const response = await deps.app.inject({ url: `/api/tasks/${TASK_ID}/metrics`, headers: { cookie: deps.cookie } });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('id 形状非法 → 404，且不会打库', async () => {
    const deps = await start({ ownerId: 7 });
    const response = await deps.app.inject({ url: '/api/tasks/not-a-ulid/metrics', headers: { cookie: deps.cookie } });
    expect(response.statusCode).toBe(404);
  });

  it('没有 task_result 消息时 verify 是空壳（verified=null，不是 true）', async () => {
    const deps = await start({ ownerId: 7, messages: [{ type: 'text', text: '聊了两句' }] });
    const response = await deps.app.inject({ url: `/api/tasks/${TASK_ID}/metrics`, headers: { cookie: deps.cookie } });
    expect(response.statusCode).toBe(200);
    const { metrics } = response.json<{ metrics: { verify: Record<string, unknown> } }>();
    expect(metrics.verify).toEqual({ status: null, summary: null, checks: [], screenshots: [], verified: null });
  });

  it('多条 task_result 时取最近那条（重试过的任务以最后结论为准）', async () => {
    const deps = await start({
      ownerId: 7,
      messages: [
        // 路由按 id DESC 取最近 5 条，第一条就是最新的
        { type: 'task_result', taskId: TASK_ID, status: 'done', summary: '最终', checks: [{ name: 'c', ok: true }] },
        { type: 'task_result', taskId: TASK_ID, status: 'failed', summary: '上一次', checks: [{ name: 'c', ok: false }] },
      ],
    });
    const response = await deps.app.inject({ url: `/api/tasks/${TASK_ID}/metrics`, headers: { cookie: deps.cookie } });
    expect(response.json<{ metrics: { verify: { verified: boolean } } }>().metrics.verify.verified).toBe(true);
  });
});

describe('不泄漏敏感内容', () => {
  it('响应里没有 cookie / 会话 token', async () => {
    const deps = await start({ ownerId: 7 });
    const response = await deps.app.inject({ url: `/api/tasks/${TASK_ID}/metrics`, headers: { cookie: deps.cookie } });
    const body = response.body;
    expect(body).not.toContain('fc_sess');
    expect(body).not.toContain(deps.cookie);
    // 会话 token 是 43 字符的 base64url：响应里不该出现任何这么长的连续 token 串。
    expect(body).not.toMatch(/[A-Za-z0-9_-]{43}/);
    expect(body).not.toContain('auth:sess');
  });
});
