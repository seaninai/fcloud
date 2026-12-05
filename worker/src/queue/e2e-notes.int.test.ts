// issue #81 的验收：同一会话两轮任务，第二轮的首个请求里要含第一轮的工程笔记。
//
// 真依赖（MySQL / Redis / S3 / Docker 沙箱），用假模型（scriptedLLM）跑：
//   第一轮：agent 写 dist/index.html + .fcloud/NOTES.md，任务 done；
//           结束前 lifecycle 把源码（含 .fcloud/）归档到 src/<conversationId>.tar.gz。
//   第二轮：新任务同一会话 → lifecycle 从 src 恢复 → 读 .fcloud/NOTES.md →
//           作为「上一轮的工程笔记」注入到本轮提示词之前。
//
// 断言的是**假模型收到的真实请求**（llm.requests[0].messages），不是我们自己的返回值，
// 这样「注入有没有真的到模型面前」是被验证过的，而不是「函数返回了字符串」。
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { ulid } from 'ulid';
import { BUCKETS } from '@fcloud/shared';
import { createLifecycle } from './lifecycle.js';
import { TEST_CAPACITY } from '../test-support/fakes.js';
import {
  setupHarness,
  insertTask,
  taskStatus,
  fakeDelivery,
  scriptedLLM,
  toolCall,
  type Harness,
} from './e2e-harness.js';
import type { ChatMessage } from '../llm/types.js';

const runnable = process.env.QUEUE_INT_TEST === '1';

/** 第一轮写的笔记：四节齐全，内容一眼能认出来。 */
const NOTES_V1 = [
  '## 做了什么',
  '做了番茄钟首页，单文件 dist/index.html。',
  '',
  '## 关键设计决定及原因',
  '用 localStorage 存状态：纯前端够用，不引后端。',
  '',
  '## 试过但放弃的方案',
  'Canvas 画进度环在 390px 下发虚，改成 SVG。',
  '',
  '## 已知问题与下一步',
  '还没有深色配色。',
].join('\n');

/** 把一次请求里的所有消息拼起来，方便断言「模型到底看到了什么」。 */
const flatten = (messages: ChatMessage[]): string =>
  messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n---\n');

describe.runIf(runnable)('issue #81 / 追加任务的记忆（真 MySQL / Redis / S3 / Docker）', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await setupHarness();
  }, 60_000);

  afterAll(async () => {
    await h?.close();
  }, 60_000);

  const lifecycleFor = (llm: ReturnType<typeof scriptedLLM>) =>
    createLifecycle({
      db: h.db,
      redis: h.redis,
      store: h.store,
      driver: h.driver,
      queue: {
        assertQueues: async () => {},
        consume: async () => {},
        cancelConsumers: async () => {},
        publishRetry: async () => {},
        publishTask: async () => {},
        queueDepth: async () => 0,
        onDisconnect: () => {},
        isConsuming: () => ({ ok: true }),
        close: async () => {},
      },
      llm,
      filesBaseUrl: 'http://127.0.0.1:8088/p',
      capacity: TEST_CAPACITY,
      agent: { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    });

  it('第二轮的首个请求里含第一轮写的 NOTES 内容（issue #81 的核心验收）', async () => {
    const conversationId = ulid().toLowerCase();

    // ---------- 第一轮：写产物 + 写笔记 ----------
    const taskId1 = ulid().toLowerCase();
    await insertTask(h.conn, { taskId: taskId1, prompt: '做一个番茄钟', conversationId });
    const lc1 = lifecycleFor(
      scriptedLLM([
        () => ({
          content: '',
          toolCalls: [
            toolCall('a1', 'write_file', { path: '/workspace/dist/index.html', content: '<h1>番茄钟 v1</h1>' }),
            toolCall('a2', 'write_file', { path: '/workspace/.fcloud/NOTES.md', content: NOTES_V1 }),
          ],
          usage: { promptTokens: 100, completionTokens: 20 },
          finishReason: 'tool_calls',
        }),
        () => ({ content: '第一轮完成', toolCalls: [], usage: { promptTokens: 120, completionTokens: 10 }, finishReason: 'stop' }),
      ]),
    );
    const r1 = await lc1.handle(fakeDelivery(taskId1).delivery);
    const row1 = await taskStatus(h.conn, taskId1);
    expect(
      r1.outcome,
      `第一轮 outcome=${r1.outcome} reason=${r1.reason ?? '-'} status=${String(row1?.status)} error=${String(row1?.error ?? '-')}`,
    ).toBe('done');

    // ---------- 第二轮：同会话的新任务 ----------
    const taskId2 = ulid().toLowerCase();
    await insertTask(h.conn, { taskId: taskId2, prompt: '把配色改成深色', conversationId });

    const llm2 = scriptedLLM([
      () => ({
        content: '按笔记里的结构改了配色',
        toolCalls: [
          toolCall('b1', 'write_file', { path: '/workspace/dist/index.html', content: '<h1>番茄钟 v2 深色</h1>' }),
        ],
        usage: { promptTokens: 140, completionTokens: 20 },
        finishReason: 'tool_calls',
      }),
      () => ({ content: '第二轮完成', toolCalls: [], usage: { promptTokens: 150, completionTokens: 10 }, finishReason: 'stop' }),
    ]);
    const lc2 = lifecycleFor(llm2);
    const r2 = await lc2.handle(fakeDelivery(taskId2).delivery);
    const row2 = await taskStatus(h.conn, taskId2);
    expect(
      r2.outcome,
      `第二轮 outcome=${r2.outcome} reason=${r2.reason ?? '-'} status=${String(row2?.status)} error=${String(row2?.error ?? '-')}`,
    ).toBe('done');

    // ---------- 核心断言：第二轮模型真的看到了第一轮的笔记 ----------
    expect(llm2.requests.length).toBeGreaterThan(0);
    const firstRequest = flatten(llm2.requests[0]!.messages);
    expect(firstRequest).toContain('【上一轮的工程笔记】');
    // 笔记的实质内容（设计理由、放弃的方案、遗留问题）都在
    expect(firstRequest).toContain('用 localStorage 存状态');
    expect(firstRequest).toContain('Canvas 画进度环在 390px 下发虚');
    expect(firstRequest).toContain('还没有深色配色');
    // 注入位置：在「本轮任务」之前，不是之后
    const messages = llm2.requests[0]!.messages;
    const notesAt = messages.findIndex((m) => typeof m.content === 'string' && m.content.includes('【上一轮的工程笔记】'));
    const taskAt = messages.findIndex((m) => m.role === 'user' && m.content === '把配色改成深色');
    expect(notesAt).toBeGreaterThan(0);
    expect(notesAt).toBeLessThan(taskAt);

    // ---------- 笔记不能出现在产物桶里 ----------
    const published = await h.store.get({ bucket: BUCKETS.sites, objectKey: `${taskId2}/.fcloud/NOTES.md` });
    expect(published, '工程笔记绝不能上传到 sites（对外发布的产物桶）').toBeNull();
    // 正常产物照旧上传
    const html = await h.store.get({ bucket: BUCKETS.sites, objectKey: `${taskId2}/index.html` });
    expect(new TextDecoder().decode(html!)).toContain('深色');
  }, 240_000);

  it('handoff 只带最近一个已结束任务的（更早的不再注入）', async () => {
    // 直接用 db 层验证 SQL 语义：连跑三个任务把 handoff 写成不同内容，
    // 第四个任务读到的必须是**第三个**那一份。
    const conversationId = ulid().toLowerCase();
    const t1 = ulid().toLowerCase();
    await insertTask(h.conn, { taskId: t1, prompt: 'p1', conversationId });
    await h.db.markRunning(t1, { attempt: 1 });
    await h.db.finishTask({ taskId: t1, status: 'done', url: null, handoff: '第一轮的摘要' });

    const t2 = ulid().toLowerCase();
    await insertTask(h.conn, { taskId: t2, prompt: 'p2', conversationId });
    await h.db.markRunning(t2, { attempt: 1 });
    await h.db.finishTask({ taskId: t2, status: 'done', url: null, handoff: '第二轮的摘要' });

    const t3 = ulid().toLowerCase();
    await insertTask(h.conn, { taskId: t3, prompt: 'p3', conversationId });

    const handoff = await h.db.previousHandoff({ conversationId, beforeTaskId: t3 });
    expect(handoff).toBe('第二轮的摘要');

    // 第三个任务自己还没结束 → 它的 handoff 不该被当成「上一轮」
    await h.db.markRunning(t3, { attempt: 1 });
    await h.db.finishTask({ taskId: t3, status: 'done', url: null });
    const t4 = ulid().toLowerCase();
    await insertTask(h.conn, { taskId: t4, prompt: 'p4', conversationId });
    // t3 没写 handoff（压缩没触发），所以仍然回落到 t2
    expect(await h.db.previousHandoff({ conversationId, beforeTaskId: t4 })).toBe('第二轮的摘要');

    // 另一个会话读不到本会话的 handoff
    expect(await h.db.previousHandoff({ conversationId: ulid().toLowerCase(), beforeTaskId: t4 })).toBeNull();
  }, 120_000);

  it('没有笔记的会话（第一轮）不会被注入任何笔记上下文', async () => {
    const taskId = ulid().toLowerCase();
    const conversationId = ulid().toLowerCase();
    await insertTask(h.conn, { taskId, prompt: '做一个新页面', conversationId });
    const llm = scriptedLLM([
      () => ({
        content: '',
        toolCalls: [toolCall('c1', 'write_file', { path: '/workspace/dist/index.html', content: '<h1>新页面</h1>' })],
        usage: { promptTokens: 80, completionTokens: 15 },
        finishReason: 'tool_calls',
      }),
      () => ({ content: '完成', toolCalls: [], usage: { promptTokens: 90, completionTokens: 5 }, finishReason: 'stop' }),
    ]);
    const lc = lifecycleFor(llm);
    const res = await lc.handle(fakeDelivery(taskId).delivery);
    expect(res.outcome).toBe('done');

    const first = flatten(llm.requests[0]!.messages);
    expect(first).not.toContain('【上一轮的工程笔记】');
    expect(first).not.toContain('【上一轮任务的交接摘要】');

    // 第一轮没笔记，第二轮也不该凭空多出一条空的笔记消息
    const taskId2 = ulid().toLowerCase();
    await insertTask(h.conn, { taskId: taskId2, prompt: '改个标题', conversationId });
    const llm2 = scriptedLLM([
      () => ({
        content: '',
        toolCalls: [toolCall('d1', 'write_file', { path: '/workspace/dist/index.html', content: '<h1>新标题</h1>' })],
        usage: { promptTokens: 80, completionTokens: 15 },
        finishReason: 'tool_calls',
      }),
      () => ({ content: '完成', toolCalls: [], usage: { promptTokens: 90, completionTokens: 5 }, finishReason: 'stop' }),
    ]);
    expect((await lifecycleFor(llm2).handle(fakeDelivery(taskId2).delivery)).outcome).toBe('done');
    expect(flatten(llm2.requests[0]!.messages)).not.toContain('【上一轮的工程笔记】');
  }, 240_000);
});
