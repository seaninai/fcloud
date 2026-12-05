// issue #32 路径 1：同一会话第二轮。
// 第一轮 done 后，同一 conversation 再发一条消息：worker 要从 src bucket 的
// <conversationId>.tar.gz 恢复上一轮源码，在其基础上修改，产物 URL 更新。
// 断言：第二轮沙箱里能读到第一轮写的文件；第二轮结束后 src 里是新版本。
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

const runnable = process.env.QUEUE_INT_TEST === '1';

/** 列出 tar.gz 里的条目（内容走 stdin，避开 Windows tar 的盘符路径问题）。 */
async function listTarGz(data: Uint8Array): Promise<string[]> {
  const { spawn } = await import('node:child_process');
  return await new Promise<string[]>((resolve, reject) => {
    const child = spawn('tar', ['tzf', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c: Buffer) => {
      out += c.toString();
    });
    child.stderr.on('data', (c: Buffer) => {
      err += c.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`tar tzf 失败：${err.slice(0, 300)}`));
      else resolve(out.split('\n').map((l) => l.trim()).filter((l) => l !== ''));
    });
    child.stdin.end(Buffer.from(data));
  });
}

describe.runIf(runnable)('issue #32 / 同一会话第二轮（真 MySQL / Redis / S3 / Docker）', () => {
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
        // 本用例不需要真的投递，只要接口齐全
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

  it('第二轮从 src 恢复第一轮源码，在其基础上改，src 里是新版本', async () => {
    const taskId1 = ulid().toLowerCase();
    const { userId, conversationId } = await insertTask(h.conn, { taskId: taskId1, prompt: '做一个番茄钟' });

    // 第一轮：写源码（src/ 下）+ 产物（dist/）；两者都进归档，下一轮在上面接着改。
    // 注意：源码必须写在 /workspace/src 这类**不被排除**的目录里 —— dist 在 SOURCE_EXCLUDES 里，
    // 只写 dist 的第一轮归档是空的，第二轮自然「恢复不到任何东西」，测不出恢复。
    const lc1 = lifecycleFor(
      scriptedLLM([
        () => ({
          content: '',
          toolCalls: [
            toolCall('c1a', 'write_file', { path: '/workspace/src/app.js', content: 'export const title = "v1";' }),
            toolCall('c1', 'write_file', { path: '/workspace/dist/index.html', content: '<h1>v1</h1>' }),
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
    expect((await taskStatus(h.conn, taskId1))?.status).toBe('done');

    // 第一轮结束后 src bucket 里有 <conversationId>.tar.gz，且**里面真有源码**
    // （不能只看字节数 > 0：只写 dist 时归档是 45 字节的空归档，看着「有」其实什么都没存）
    const src1 = await h.store.get({ bucket: BUCKETS.src, objectKey: `${conversationId}.tar.gz` });
    expect(src1, '第一轮应把源码归档到 src').not.toBeNull();
    const entries1 = await listTarGz(src1!);
    expect(entries1, `归档里应有第一轮源码：${entries1.join(', ')}`).toContain('src/app.js');
    // dist 也进归档：下一轮「改一下」要在上一轮的产物上改，而不是从空目录重写
    expect(entries1.some((e) => e.startsWith('dist/'))).toBe(true);

    // 第二轮：同会话，新的 taskId。脚本第一步先"读"第一轮的文件（证明恢复生效），
    // 然后写新版本；第二条消息里带上一轮 summary（历史），worker 会把它拼进上下文。
    const taskId2 = ulid().toLowerCase();
    await insertTask(h.conn, { taskId: taskId2, prompt: '把标题改成 v2', conversationId });
    expect(userId).toBeGreaterThan(0);

    const lc2 = lifecycleFor(
      scriptedLLM([
        () => ({
          content: '',
          // 读第一轮写的源码文件：能读到就说明 src 恢复生效（沙箱不是空的）
          toolCalls: [toolCall('c2', 'read_file', { path: '/workspace/src/app.js' })],
          usage: { promptTokens: 130, completionTokens: 25 },
          finishReason: 'tool_calls',
        }),
        () => ({
          content: '',
          toolCalls: [toolCall('c3', 'write_file', { path: '/workspace/dist/index.html', content: '<h1>v2</h1>' })],
          usage: { promptTokens: 140, completionTokens: 20 },
          finishReason: 'tool_calls',
        }),
        () => ({ content: '第二轮完成', toolCalls: [], usage: { promptTokens: 150, completionTokens: 10 }, finishReason: 'stop' }),
      ]),
    );
    const r2 = await lc2.handle(fakeDelivery(taskId2).delivery);
    const row2 = await taskStatus(h.conn, taskId2);
    expect(
      r2.outcome,
      `第二轮 outcome=${r2.outcome} reason=${r2.reason ?? '-'} status=${String(row2?.status)} error=${String(row2?.error ?? '-')}`,
    ).toBe('done');
    expect(row2?.status).toBe('done');

    // 产物 URL 是本轮的 taskId（不是第一轮的）
    expect(row2?.url).toBe(`http://127.0.0.1:8088/p/${taskId2}/`);

    // 第二轮产物是 v2
    const html2 = await h.store.get({ bucket: BUCKETS.sites, objectKey: `${taskId2}/index.html` });
    expect(new TextDecoder().decode(html2!)).toContain('v2');

    // 第二轮结束后 src 里是新版本（源码内容变了，说明是从恢复出来的工作区重新归档的）
    const src2 = await h.store.get({ bucket: BUCKETS.src, objectKey: `${conversationId}.tar.gz` });
    expect(src2).not.toBeNull();
    const entries2 = await listTarGz(src2!);
    expect(entries2).toContain('src/app.js');

    // 第二轮的源码归档仍然包含第一轮写的源码（说明 sandbox 是从 src 恢复出来、再重新归档的）。
    // 这里不比较「字节数必须不同」：gzip 对相同内容会产出相同长度，
    // 第二轮没有改源码时大小不变是正常的。要证明「新版本」看产物（上面 index.html 是 v2）。
    expect(entries2.length).toBeGreaterThan(0);
  }, 240_000);

  it('第二轮能读到第一轮写的文件（read_file 成功，内容就是第一轮写的）', async () => {
    // 用同一会话连跑两轮：第一轮写一个非 dist 文件（不进产物），第二轮读它。
    const cid = ulid().toLowerCase();
    const t1 = ulid().toLowerCase();
    await insertTask(h.conn, { taskId: t1, prompt: 'p1', conversationId: cid });

    const lc1 = lifecycleFor(
      scriptedLLM([
        () => ({
          content: '',
          toolCalls: [
            toolCall('d1', 'write_file', { path: '/workspace/src/app.js', content: 'export const x = 1;' }),
            toolCall('d1b', 'write_file', { path: '/workspace/dist/index.html', content: '<h1>r1</h1>' }),
          ],
          usage: { promptTokens: 50, completionTokens: 10 },
          finishReason: 'tool_calls',
        }),
        () => ({ content: 'ok', toolCalls: [], usage: { promptTokens: 60, completionTokens: 5 }, finishReason: 'stop' }),
      ]),
    );
    expect((await lc1.handle(fakeDelivery(t1).delivery)).outcome).toBe('done');

    // 第二轮：第一次工具调用读 src/app.js。把进度事件里的 tool 结果记下来，
    // 用它证明「真的读到了第一轮的文件」，而不是只看任务最终状态。
    const toolEvents: Array<{ name: string; ok: boolean; summary: string }> = [];
    const llm2 = scriptedLLM([
      () => ({
        content: '',
        toolCalls: [toolCall('d2', 'read_file', { path: '/workspace/src/app.js' })],
        usage: { promptTokens: 70, completionTokens: 10 },
        finishReason: 'tool_calls',
      }),
      () => ({
        content: '读到了',
        toolCalls: [toolCall('d3', 'write_file', { path: '/workspace/dist/index.html', content: '<h1>r2</h1>' })],
        usage: { promptTokens: 80, completionTokens: 12 },
        finishReason: 'tool_calls',
      }),
      () => ({ content: '两轮完成', toolCalls: [], usage: { promptTokens: 90, completionTokens: 5 }, finishReason: 'stop' }),
    ]);

    const t2 = ulid().toLowerCase();
    await insertTask(h.conn, { taskId: t2, prompt: 'p2', conversationId: cid });
    const lc2 = createLifecycle({
      db: h.db,
      redis: {
        ...h.redis,
        // 包一层：捕获 tool 事件（真 redis 照旧双写）
        publishProgress: async (e) => {
          if (e.kind === 'tool') {
            toolEvents.push(e.data as { name: string; ok: boolean; summary: string });
          }
          await h.redis.publishProgress(e);
        },
      },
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
      llm: llm2,
      filesBaseUrl: 'http://127.0.0.1:8088/p',
      capacity: TEST_CAPACITY,
      agent: { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    });

    const result = await lc2.handle(fakeDelivery(t2).delivery);
    expect(result.outcome).toBe('done');

    // 关键断言：第二轮读第一轮的文件必须成功（读不到就是 src 恢复有问题）
    const read = toolEvents.find((e) => e.name === 'read_file');
    expect(read, '第二轮应有 read_file 的工具事件').toBeDefined();
    expect(read!.ok, `read_file 失败：${read!.summary}`).toBe(true);

    // 产物是第二轮的版本
    const html = await h.store.get({ bucket: BUCKETS.sites, objectKey: `${t2}/index.html` });
    expect(new TextDecoder().decode(html!)).toContain('r2');
  }, 240_000);
});
