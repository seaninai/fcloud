// issue #40 端到端：lifecycle 的 verifying 阶段接上真浏览器验收 + 修复循环。
// 验收要求：
//   1) 故意有 console 报错 + 手机横向溢出的站点 → 第一次验收不过 → agent 修一轮 → 通过
//   2) 修不好的 → failed，且原因是人话
//
// 跑法：QUEUE_INT_TEST=1 SANDBOX_TEST_IMAGE=fcloud-sandbox:local npm run -w worker test:int
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { ulid } from 'ulid';
import mysql from 'mysql2/promise';
import { createDb, type Db } from '../db/mysql.js';
import { createRedis, type RedisClient } from '../db/redis.js';
import { createObjectStore, type ObjectStore } from '../storage/s3.js';
import { createQueue, type QueueClient, type Delivery } from './rabbit.js';
import { createLifecycle, MAX_FIX_ROUNDS } from './lifecycle.js';
import { TEST_CAPACITY } from '../test-support/fakes.js';
import { DockerSandboxDriver } from '../sandbox/docker.js';
import type { LLMClient, LLMRequest, LLMResult } from '../llm/types.js';

const runnable = process.env.QUEUE_INT_TEST === '1';
const IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'fcloud-sandbox:local';
const MYSQL_URL = 'mysql://fcloud:fcloud@127.0.0.1:3306/fcloud';
const REDIS_URL = 'redis://127.0.0.1:6379';
const AMQP_URL = 'amqp://fcloud:fcloud@127.0.0.1:5672';
const S3 = { endpoint: 'http://127.0.0.1:9000', accessKey: 'fclouddev', secretKey: 'fclouddev-secret', region: 'us-east-1' };

const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
  id,
  type: 'function' as const,
  function: { name, arguments: JSON.stringify(args) },
});

/** 按脚本依次回复；脚本用完就重复最后一条。 */
function scripted(script: Array<() => LLMResult>): LLMClient & { calls: number } {
  let n = 0;
  const client = {
    calls: 0,
    async complete(_req: LLMRequest): Promise<LLMResult> {
      client.calls += 1;
      const fn = script[Math.min(n, script.length - 1)]!;
      n += 1;
      return fn();
    },
  };
  return client;
}

const ok = (content: string): LLMResult => ({ content, toolCalls: [], usage: { promptTokens: 10, completionTokens: 5 }, finishReason: 'stop' });
const write = (path: string, content: string): LLMResult => ({
  content: '',
  toolCalls: [toolCall(`w${Math.random().toString(36).slice(2, 6)}`, 'write_file', { path, content })],
  usage: { promptTokens: 10, completionTokens: 5 },
  finishReason: 'tool_calls',
});

describe.runIf(runnable)('issue #40 端到端 / verifying 接真浏览器验收', () => {
  let conn: mysql.Connection;
  let db: Db;
  let redis: RedisClient;
  let store: ObjectStore;
  let queue: QueueClient;
  let driver: DockerSandboxDriver;

  beforeAll(async () => {
    conn = await mysql.createConnection(MYSQL_URL);
    db = createDb(MYSQL_URL);
    redis = createRedis(REDIS_URL);
    store = createObjectStore(S3);
    driver = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-q', maxContainers: 8 });
    await driver.reapStale(0);
    const realQueue = createQueue(AMQP_URL, { prefetchTasks: 5 });
    await realQueue.assertQueues();
    queue = realQueue;
  }, 120_000);

  afterAll(async () => {
    await queue?.close();
    await db?.close();
    await redis?.close();
    store?.close();
    await conn?.end();
    await driver?.reapStale(0);
  }, 120_000);

  const insertTask = async (taskId: string, prompt: string): Promise<string> => {
    const conversationId = ulid().toLowerCase();
    const [u] = await conn.query<mysql.ResultSetHeader>("INSERT INTO users (email, password_hash, role) VALUES (?, 'x', 'user')", [
      `v40-${taskId}@example.com`,
    ]);
    await conn.query('INSERT INTO conversations (id, user_id, title) VALUES (?, ?, ?)', [conversationId, u.insertId, '验收测试']);
    await conn.query("INSERT INTO tasks (id, conversation_id, user_id, type, status, prompt, attempt) VALUES (?, ?, ?, 'site', 'queued', ?, 1)", [
      taskId,
      conversationId,
      u.insertId,
      prompt,
    ]);
    await conn.query('INSERT INTO messages (conversation_id, task_id, role, content) VALUES (?, ?, ?, ?)', [
      conversationId,
      taskId,
      'user',
      JSON.stringify({ type: 'text', text: prompt }),
    ]);
    return conversationId;
  };

  const fakeDelivery = (taskId: string): { delivery: Delivery; calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      delivery: { message: { v: 1, taskId, type: 'site', attempt: 1 }, raw: {} as Delivery['raw'], redelivered: false, ack: () => calls.push('ack') },
    };
  };

  const lifecycleFor = (llm: LLMClient) =>
    createLifecycle({
      db,
      redis,
      store,
      driver,
      queue,
      llm,
      filesBaseUrl: 'http://127.0.0.1:8088/p',
      capacity: TEST_CAPACITY,
      agent: { maxTurns: 15, maxTokens: 200_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    });

  it('第一轮不合格 → agent 修一轮 → 通过（checks 全绿，有截图）', { timeout: 600_000 }, async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(taskId, '做一个番茄钟');

    // 脚本：第 1 次写坏页面（溢出 + console 报错），第 2 次（收到修复提示后）写好的页面
    const llm = scripted([
      () =>
        write(
          '/workspace/dist/index.html',
          '<!doctype html><html><head><meta charset="utf-8"></head><body>' +
            '<div style="width:900px;height:200px;background:#c00"></div>' +
            '<script>console.error("故意的报错");</script></body></html>',
        ),
      () => ok('做好了'),
      // 修复轮：写成响应式的干净页面
      () => write('/workspace/dist/index.html', '<!doctype html><html><head><meta charset="utf-8"></head><body><div style="max-width:100%;height:100px;background:#090"></div></body></html>'),
      () => ok('修好了'),
    ]);

    const d = fakeDelivery(taskId);
    const result = await lifecycleFor(llm).handle(d.delivery);

    expect(result.outcome, `reason=${result.reason ?? '-'}`).toBe('done');

    // 任务表状态
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT status, url FROM tasks WHERE id = ?', [taskId]);
    expect(rows[0]!.status).toBe('done');

    // task_result 里有 checks（全绿）和 screenshots
    const [msgs] = await conn.query<mysql.RowDataPacket[]>("SELECT content FROM messages WHERE task_id = ? AND role = 'assistant'", [taskId]);
    expect(msgs).toHaveLength(1);
    const content = typeof msgs[0]!.content === 'string' ? JSON.parse(msgs[0]!.content) : msgs[0]!.content;
    expect(content.checks, 'task_result 应带 checks').toBeDefined();
    expect(content.checks.length).toBeGreaterThanOrEqual(8); // 桌面 + 手机各 4 项，加链接检查
    expect(content.checks.every((c: { ok: boolean }) => c.ok), JSON.stringify(content.checks)).toBe(true);
    expect(content.screenshots, 'task_result 应带截图 URL').toHaveLength(2);
    // 截图真的传到了 S3（filesBaseUrl 是 http://127.0.0.1:8088/p，对应 nginx 的 /p/ → sites 桶）
    for (const url of content.screenshots as string[]) {
      expect(url.startsWith('http://127.0.0.1:8088/p/')).toBe(true);
      const key = url.replace('http://127.0.0.1:8088/p/', '');
      const obj = await store.get({ bucket: 'sites', objectKey: key });
      expect(obj, `截图 ${key} 应存在`).not.toBeNull();
      expect(obj!.byteLength).toBeGreaterThan(1000);
    }
    // 修了一轮（agent 被调用了 4 次：任务 2 次 + 修复 2 次）
    expect(llm.calls).toBe(4);
    expect(d.calls).toEqual(['ack']);
  });

  it('修不好 → failed，原因是一句人话（不是原始输出）', { timeout: 600_000 }, async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(taskId, '做一个故意坏的页面');

    // 每次（包括 2 轮修复）都写同一个坏页面：溢出 + console 报错
    const llm = scripted([
      () =>
        write(
          '/workspace/dist/index.html',
          '<!doctype html><html><head><meta charset="utf-8"></head><body>' +
            '<div style="width:900px;height:200px"></div><script>console.error("never fixed");</script></body></html>',
        ),
      () => ok('做完了'),
      () =>
        write(
          '/workspace/dist/index.html',
          '<!doctype html><html><head><meta charset="utf-8"></head><body>' +
            '<div style="width:900px;height:200px"></div><script>console.error("never fixed");</script></body></html>',
        ),
      () => ok('又做完了（但还是坏的）'),
    ]);

    const result = await lifecycleFor(llm).handle(fakeDelivery(taskId).delivery);
    expect(result.outcome).toBe('failed');

    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT status, error FROM tasks WHERE id = ?', [taskId]);
    expect(rows[0]!.status).toBe('failed');
    const err = String(rows[0]!.error);
    // 人话：中文、说清是横向溢出、不是 scrollWidth / 英文原文
    expect(err).toContain('横向溢出');
    expect(err).not.toContain('scrollWidth');
    expect(err).not.toContain('tar:');
    expect(err.length).toBeLessThan(160); // 一行能读完

    // 最多修 MAX_FIX_ROUNDS 轮：任务 2 次 + 修复 2 轮 × 2 次 = 6 次以内
    expect(llm.calls).toBeLessThanOrEqual(2 + MAX_FIX_ROUNDS * 2);
  });

  it('验收工具坏了（无 chromium 的镜像）→ 任务照常 done，不重试不修（review 意见）', { timeout: 600_000 }, async () => {
    // 用没有 chromium 的镜像：浏览器必然起不来，走 infra 路径
    const noChromeDriver = new DockerSandboxDriver({ image: 'node:22-bookworm', namePrefix: 'fcloud-q', maxContainers: 8 });
    const taskId = ulid().toLowerCase();
    await insertTask(taskId, '做一个页面');

    const llm = scripted([
      () => write('/workspace/dist/index.html', '<!doctype html><html><body><h1>hi</h1></body></html>'),
      () => ok('做好了'),
    ]);

    const lc = createLifecycle({
      db,
      redis,
      store,
      driver: noChromeDriver,
      queue,
      llm,
      filesBaseUrl: 'http://127.0.0.1:8088/p',
      capacity: TEST_CAPACITY,
      agent: { maxTurns: 15, maxTokens: 200_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    });
    const d = fakeDelivery(taskId);
    const result = await lc.handle(d.delivery);

    // 关键：任务照常 done（不是 failed、不是 retry）
    expect(result.outcome, `reason=${result.reason ?? '-'}`).toBe('done');

    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT status, error FROM tasks WHERE id = ?', [taskId]);
    expect(rows[0]!.status).toBe('done');
    expect(rows[0]!.error).toBeNull();

    // checks 里有一条 verify.infra，detail 是人话
    const [msgs] = await conn.query<mysql.RowDataPacket[]>("SELECT content FROM messages WHERE task_id = ? AND role = 'assistant'", [taskId]);
    const content = typeof msgs[0]!.content === 'string' ? JSON.parse(msgs[0]!.content) : msgs[0]!.content;
    expect(content.checks).toBeDefined();
    expect(content.checks).toHaveLength(1);
    expect(content.checks[0].name).toBe('verify.infra');
    expect(content.checks[0].ok).toBe(false);
    expect(String(content.checks[0].detail)).toContain('这次没能完成自动验收');
    expect(String(content.checks[0].detail)).not.toContain('ENOENT'); // 不能是原始英文

    // 没有重跑 agent（只调用了第一轮那 2 次），也没有投 retry
    expect(llm.calls).toBe(2);

    await noChromeDriver.reapStale(0);
  });

  it('修复轮的 token 累加（不覆盖第一轮）', { timeout: 600_000 }, async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(taskId, '做一个番茄钟');

    // 第一轮写坏页面（会触发修复），修复轮写好页面
    let n = 0;
    const bad = '<!doctype html><html><head><meta charset="utf-8"></head><body><div style="width:900px;height:200px"></div></body></html>';
    const good = '<!doctype html><html><head><meta charset="utf-8"></head><body><div style="max-width:100%;height:100px"></div></body></html>';
    const llm = {
      async complete(): Promise<LLMResult> {
        n += 1;
        if (n === 1) {
          return { content: '', toolCalls: [toolCall('t1', 'write_file', { path: '/workspace/dist/index.html', content: bad })], usage: { promptTokens: 100, completionTokens: 20 }, finishReason: 'tool_calls' };
        }
        if (n === 2) {
          return { content: '第一轮完成', toolCalls: [], usage: { promptTokens: 40, completionTokens: 10 }, finishReason: 'stop' };
        }
        if (n === 3) {
          return { content: '', toolCalls: [toolCall('t3', 'write_file', { path: '/workspace/dist/index.html', content: good })], usage: { promptTokens: 50, completionTokens: 10 }, finishReason: 'tool_calls' };
        }
        return { content: '修好了', toolCalls: [], usage: { promptTokens: 30, completionTokens: 8 }, finishReason: 'stop' };
      },
    } as unknown as LLMClient;

    const result = await lifecycleFor(llm).handle(fakeDelivery(taskId).delivery);
    expect(result.outcome).toBe('done');

    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT status, tokens_in, tokens_out FROM tasks WHERE id = ?', [taskId]);
    expect(rows[0]!.status).toBe('done');
    // 第一轮 100+40=140 prompt / 20+10=30 completion；修复轮 +50+30 / +10+8
    // 只记最后一轮会得到 ≤ 80 prompt、≤ 18 completion —— 必须严格大于它
    expect(Number(rows[0]!.tokens_in)).toBeGreaterThan(140);
    expect(Number(rows[0]!.tokens_out)).toBeGreaterThan(30);
  });
});
