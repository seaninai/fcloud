// 生命周期集成测试（issue #5 验收）：真 MySQL / Redis / RabbitMQ / S3 / Docker。
// 运行：npm run -w worker test:int
//
// 覆盖：
//   - 成功：queued → running → verifying → done，产物能通过 nginx 打开，artifacts/messages/token 都写了
//   - 失败重试 3 次后 failed
//   - 取消：cancel:<taskId> 命中后写 canceled
//   - 重复投递不重复执行
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { ulid } from 'ulid';
import mysql from 'mysql2/promise';
import { Redis } from 'ioredis';
import { BUCKETS } from '@fcloud/shared';
import { HISTORY_LIMIT, createDb, type Db } from '../db/mysql.js';
import { createRedis, type RedisClient } from '../db/redis.js';
import { createObjectStore, type ObjectStore } from '../storage/s3.js';
import { createQueue, type QueueClient, type Delivery } from './rabbit.js';
import { createLifecycle } from './lifecycle.js';
import { TEST_CAPACITY } from '../test-support/fakes.js';
import { DockerSandboxDriver } from '../sandbox/docker.js';
import type { LLMClient, LLMRequest, LLMResult } from '../llm/types.js';

const IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'node:22-bookworm';
const runnable = process.env.QUEUE_INT_TEST === '1';

const MYSQL_URL = 'mysql://fcloud:fcloud@127.0.0.1:3306/fcloud';
const REDIS_URL = 'redis://127.0.0.1:6379';
const AMQP_URL = 'amqp://fcloud:fcloud@127.0.0.1:5672';
const S3 = {
  endpoint: 'http://127.0.0.1:9000',
  accessKey: 'fclouddev',
  secretKey: 'fclouddev-secret',
  region: 'us-east-1',
};

/** 按调用次数给不同回复的假 LLM。 */
function scriptedLLM(script: Array<(n: number) => LLMResult>): LLMClient {
  let n = 0;
  return {
    async complete(_req: LLMRequest): Promise<LLMResult> {
      const fn = script[Math.min(n, script.length - 1)]!;
      n += 1;
      return fn(n);
    },
  };
}

const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
  id,
  type: 'function' as const,
  function: { name, arguments: JSON.stringify(args) },
});

/** 一个能成功交付的最小脚本：写 index.html → 收尾。 */
const successScript = () =>
  scriptedLLM([
    () => ({
      content: '',
      toolCalls: [toolCall('c1', 'write_file', { path: '/workspace/dist/index.html', content: '<h1>fcloud</h1>' })],
      usage: { promptTokens: 100, completionTokens: 20 },
      finishReason: 'tool_calls',
    }),
    () => ({ content: '做好了', toolCalls: [], usage: { promptTokens: 120, completionTokens: 10 }, finishReason: 'stop' }),
  ]);

/** 永远抛错的 LLM：用来把任务一路打到 failed。 */
const failingLLM: LLMClient = {
  async complete(): Promise<LLMResult> {
    throw new Error('模拟 LLM 网关 502');
  },
};

const insertTask = async (conn: mysql.Connection, taskId: string, prompt: string): Promise<{ userId: number; conversationId: string }> => {
  const conversationId = ulid().toLowerCase();
  const [userRes] = await conn.query<mysql.ResultSetHeader>(
    "INSERT INTO users (email, password_hash, role) VALUES (?, 'x', 'user')",
    [`int-${taskId}@example.com`],
  );
  const userId = userRes.insertId;
  await conn.query('INSERT INTO conversations (id, user_id, title) VALUES (?, ?, ?)', [conversationId, userId, '测试会话']);
  await conn.query('INSERT INTO tasks (id, conversation_id, user_id, type, status, prompt) VALUES (?, ?, ?, ?, ?, ?)', [
    taskId,
    conversationId,
    userId,
    'site',
    'queued',
    prompt,
  ]);
  // 用户消息（CONTRACTS §6 的 text 形状）
  await conn.query('INSERT INTO messages (conversation_id, task_id, role, content) VALUES (?, ?, ?, ?)', [
    conversationId,
    taskId,
    'user',
    JSON.stringify({ type: 'text', text: prompt }),
  ]);
  return { userId, conversationId };
};

const taskStatus = async (conn: mysql.Connection, taskId: string): Promise<Record<string, unknown> | null> => {
  const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT status, url, error, tokens_in, tokens_out, attempt FROM tasks WHERE id = ?', [taskId]);
  return (rows[0] as Record<string, unknown>) ?? null;
};

/** 把 Delivery 包一个记录 ack 的壳，测试里不需要真 RabbitMQ 也能验证「ack 在写终态之后」。 */
const fakeDelivery = (taskId: string, type: 'site' | 'video' = 'site', attempt = 1, redelivered = false) => {
  const calls: string[] = [];
  const delivery: Delivery = {
    message: { v: 1, taskId, type, attempt },
    raw: {} as Delivery['raw'],
    redelivered,
    ack: () => calls.push('ack'),
  };
  return { delivery, calls };
};

describe.runIf(runnable)('任务生命周期（真 MySQL / Redis / S3 / Docker）', () => {
  let conn: mysql.Connection;
  let db: Db;
  let redis: RedisClient;
  let store: ObjectStore;
  let queue: QueueClient;
  let driver: DockerSandboxDriver;
  const published: Array<{ queue: string; body: Record<string, unknown> }> = [];

  beforeAll(async () => {
    conn = await mysql.createConnection(MYSQL_URL);
    db = createDb(MYSQL_URL);
    redis = createRedis(REDIS_URL);
    store = createObjectStore(S3);
    // 容量上限调大，并先清掉上一次跑挂掉留下的沙箱容器（issue #24）。
    // 默认 maxContainers=4，残留 4 个容器就会让 driver.create 抛 SandboxCapacityError，
    // 于是「中止」用例在跑到 agent 之前就进了 capacity 分支，拿到 retry 而报成
    // 「expected 'retry' to be 'aborted'」——那不是 abort 判定错了，是环境不干净。
    driver = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-q', maxContainers: 32 });
    await driver.reapStale(0);
    // 用真的 RabbitMQ 客户端，但 publishRetry/publishTask 换成本地记录，避免测试互相干扰队列。
    const realQueue = createQueue(AMQP_URL, { prefetchTasks: 5 });
    await realQueue.assertQueues();
    queue = {
      ...realQueue,
      publishRetry: async (message) => {
        published.push({ queue: 'fcloud.retry', body: message as unknown as Record<string, unknown> });
      },
      publishTask: async (message) => {
        published.push({ queue: 'fcloud.tasks', body: message as unknown as Record<string, unknown> });
      },
    };
  }, 60_000);

  afterAll(async () => {
    await queue?.close();
    await db?.close();
    await redis?.close();
    store?.close();
    await conn?.end();
  });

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
      agent: { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    });

  it('成功路径：done + url + 产物可访问 + artifacts/messages/token 都写了', async () => {
    const taskId = ulid().toLowerCase();
    const { userId } = await insertTask(conn, taskId, '做一个番茄钟网页');
    await redis.setCanceled(taskId).then(async () => {
      // 清掉可能的旧标记（同一个 taskId 不会重复，保险起见）
      const raw = new Redis(REDIS_URL);
      await raw.del(`cancel:${taskId}`);
      await raw.quit();
    });

    const { delivery, calls } = fakeDelivery(taskId);
    const result = await lifecycleFor(successScript()).handle(delivery);

    // 失败时把真实异常 reason 打出来：这条用例同时覆盖 S3 上传、DB 终态、Redis 计数，
    // 只说「expected retry to be done」看不出是哪一步挂的（issue #24 排查用）。
    const row0 = await taskStatus(conn, taskId);
    expect(
      result.outcome,
      `outcome=${result.outcome} reason=${result.reason ?? '-'} status=${String(row0?.status)} error=${String(row0?.error ?? '-')}`,
    ).toBe('done');
    const row = row0;
    expect(row?.status).toBe('done');
    expect(row?.url).toBe(`http://127.0.0.1:8088/p/${taskId}/`);
    expect(Number(row?.tokens_in)).toBeGreaterThan(0);
    expect(Number(row?.tokens_out)).toBeGreaterThan(0);

    // ack 在写终态之后
    expect(calls).toEqual(['ack']);

    // artifacts：sites 下的 index.html + src 归档
    const [arts] = await conn.query<mysql.RowDataPacket[]>('SELECT kind, bucket, object_key, content_type FROM artifacts WHERE task_id = ?', [taskId]);
    expect(arts.some((a) => (a as { kind: string }).kind === 'site')).toBe(true);
    expect(arts.some((a) => (a as { kind: string }).kind === 'src')).toBe(true);

    // 产物真的传到了 S3，而且 Content-Type 正确
    const html = await store.get({ bucket: BUCKETS.sites, objectKey: `${taskId}/index.html` });
    expect(html).not.toBeNull();
    expect(new TextDecoder().decode(html!)).toContain('fcloud');

    // assistant 消息写成 task_result
    const [msgs] = await conn.query<mysql.RowDataPacket[]>('SELECT role, content FROM messages WHERE task_id = ?', [taskId]);
    const assistantMsg = msgs.find((m) => (m as { role: string }).role === 'assistant') as { content: unknown } | undefined;
    // MySQL 的 JSON 列读回来已经是对象（不是字符串），两种形态都接受。
    const content = typeof assistantMsg?.content === 'string' ? (JSON.parse(assistantMsg.content) as unknown) : assistantMsg?.content;
    expect(content).toMatchObject({ type: 'task_result', status: 'done' });

    // running 计数减回去了，token 计入了当日，进度日志有内容
    const raw = new Redis(REDIS_URL);
    expect(Number(await raw.get(`running:${userId}`))).toBeLessThanOrEqual(0);
    expect(Number(await raw.get(`tokens:${todayKey()}`))).toBeGreaterThan(0);
    const log = await raw.lrange(`progress-log:${taskId}`, 0, -1);
    await raw.quit();
    // 进度事件里能看到 status 流转与 done
    expect(log.length).toBeGreaterThan(0);
    const kinds = log.map((l) => (JSON.parse(l) as { kind: string }).kind);
    expect(kinds).toContain('status');
    expect(kinds).toContain('done');
    expect(kinds.at(-1)).toBe('done');
  }, 240_000);

  it('产物里没有 index.html 时判 failed（verifying 阶段）', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(conn, taskId, '随便做点什么');
    const llm = scriptedLLM([() => ({ content: '没写文件', toolCalls: [], usage: { promptTokens: 10, completionTokens: 5 }, finishReason: 'stop' })]);
    const { delivery } = fakeDelivery(taskId);
    const result = await lifecycleFor(llm).handle(delivery);
    const row0 = await taskStatus(conn, taskId);
    expect(
      result.outcome,
      `outcome=${result.outcome} reason=${result.reason ?? '-'} status=${String(row0?.status)} error=${String(row0?.error ?? '-')}`,
    ).toBe('failed');
    const row = row0;
    expect(row?.status).toBe('failed');
    expect(String(row?.error)).toContain('index.html');
  }, 240_000);

  it('失败重试：attempt 1/2 投 retry，第 3 次（attempt=3）写 failed（共 3 次执行）', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(conn, taskId, 'p');
    const lc = lifecycleFor(failingLLM);

    // 第 1 次（attempt=1，api 第一次发消息就是这个值）→ retry，消息 attempt=2
    const d1 = fakeDelivery(taskId, 'site', 1);
    expect((await lc.handle(d1.delivery)).outcome).toBe('retry');
    const retry1 = published.filter((p) => p.queue === 'fcloud.retry').at(-1);
    expect(retry1?.body).toMatchObject({ taskId, attempt: 2 });
    // 重试期间任务回到 queued
    expect((await taskStatus(conn, taskId))?.status).toBe('queued');
    // issue #26：开始处理时把当前 attempt 写回库里（这次是第 1 次执行）
    expect(Number((await taskStatus(conn, taskId))?.attempt)).toBe(1);

    // 第 2 次（attempt=2）→ retry，attempt=3
    const d2 = fakeDelivery(taskId, 'site', 2);
    expect((await lc.handle(d2.delivery)).outcome).toBe('retry');
    expect(published.filter((p) => p.queue === 'fcloud.retry').at(-1)?.body).toMatchObject({ taskId, attempt: 3 });
    expect(Number((await taskStatus(conn, taskId))?.attempt)).toBe(2);

    // 第 3 次（attempt=3）→ failed（MAX_TASK_ATTEMPTS=3，这是最后一次执行）
    const d3 = fakeDelivery(taskId, 'site', 3);
    expect((await lc.handle(d3.delivery)).outcome).toBe('failed');
    const row = await taskStatus(conn, taskId);
    expect(Number(row?.attempt)).toBe(3);
    expect(row?.status).toBe('failed');
    expect(String(row?.error)).toContain('模拟 LLM 网关 502');
    // 这次不再投 retry
    expect(published.filter((p) => p.queue === 'fcloud.retry' && (p.body as { taskId: string }).taskId === taskId)).toHaveLength(2);
  }, 240_000);

  it('取消：cancel 标记命中后写 canceled + done 事件是 canceled', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(conn, taskId, 'p');
    const raw = new Redis(REDIS_URL);
    await raw.set(`cancel:${taskId}`, '1', 'EX', 60);
    await raw.quit();

    // LLM 第一次就会调用工具，但 agent 每轮开始检查取消 → 直接 canceled
    const { delivery, calls } = fakeDelivery(taskId);
    const result = await lifecycleFor(successScript()).handle(delivery);
    expect(result.outcome).toBe('canceled');
    expect(calls).toEqual(['ack']);
    const row = await taskStatus(conn, taskId);
    expect(row?.status).toBe('canceled');
  }, 240_000);

  it('重复投递：第一次执行完后第二次直接跳过（幂等）', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(conn, taskId, 'p');
    const lc = lifecycleFor(successScript());
    const first = await lc.handle(fakeDelivery(taskId).delivery);
    // 第一次应是 done；不是的话把原因打出来（issue #24 排查用）：
    // retry 说明走了异常/容量分支，要能看到真正的 error 是什么。
    expect(
      first.outcome,
      `outcome=${first.outcome} reason=${first.reason ?? '-'} taskStatus=${(await taskStatus(conn, taskId))?.status} ` +
        `taskError=${String((await taskStatus(conn, taskId))?.error ?? '-')}`,
    ).toBe('done');

    const second = fakeDelivery(taskId);
    const again = await lc.handle(second.delivery);
    expect(again.outcome).toBe('skipped');
    expect(again.reason).toBe('terminal');
    expect(second.calls).toEqual(['ack']);
  }, 240_000);

  it('沙箱容量不足且等满上限：任务保持 queued、attempt 不变发到 retry（issue #109）', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(conn, taskId, 'p');
    // maxContainers=0 → create 立刻抛 SandboxCapacityError
    const noCapacity = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-q', maxContainers: 0 });
    const lc = createLifecycle({
      db,
      redis,
      store,
      driver: noCapacity,
      queue,
      llm: successScript(),
      filesBaseUrl: 'http://127.0.0.1:8088/p',
      // issue #109：容量不足现在会**原地等**（5s→30s，默认 30 分钟）。
      // 这个用例测的是「等满上限以后」的老流程，所以把上限设成 0，不真的等。
      capacity: { ...TEST_CAPACITY, maxWaitMs: 0 },
      agent: { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    });
    const d = fakeDelivery(taskId, 'site', 2);
    const result = await lc.handle(d.delivery);
    expect(result.outcome).toBe('retry');
    expect(result.reason).toBe('capacity');
    expect(published.filter((p) => p.queue === 'fcloud.retry').at(-1)?.body).toMatchObject({ taskId, attempt: 2 });
    // 任务仍是 queued（不能是 running）
    expect((await taskStatus(conn, taskId))?.status).toBe('queued');
  }, 240_000);

  it('崩溃恢复：任务停在 running 时，broker 重投（redelivered）要接管并重做到 done', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(conn, taskId, 'p');
    // 模拟上一个 worker 被 kill：任务行停在 running，消息没 ack。
    await conn.query("UPDATE tasks SET status='running', started_at=CURRENT_TIMESTAMP(3) WHERE id=?", [taskId]);
    expect((await taskStatus(conn, taskId))?.status).toBe('running');

    const lc = lifecycleFor(successScript());
    const d = fakeDelivery(taskId, 'site', 1, true); // redelivered = true
    const result = await lc.handle(d.delivery);

    const row0 = await taskStatus(conn, taskId);
    expect(
      result.outcome,
      `outcome=${result.outcome} reason=${result.reason ?? '-'} status=${String(row0?.status)} error=${String(row0?.error ?? '-')}`,
    ).toBe('done');
    const row = row0;
    expect(row?.status).toBe('done');
    expect(row?.url).toBe(`http://127.0.0.1:8088/p/${taskId}/`);
    expect(d.calls).toEqual(['ack']);
  }, 240_000);

  it('非重投（redelivered=false）时 running 任务不接管，避免重复投递并发执行', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(conn, taskId, 'p');
    await conn.query("UPDATE tasks SET status='running', started_at=CURRENT_TIMESTAMP(3) WHERE id=?", [taskId]);

    const lc = lifecycleFor(successScript());
    const d = fakeDelivery(taskId, 'site', 1, false);
    const result = await lc.handle(d.delivery);

    expect(result.outcome).toBe('skipped');
    expect(result.reason).toBe('not-queued');
    expect(d.calls).toEqual(['ack']);
  }, 240_000);

  it('worker 中止（断线 AbortSignal）：不写终态、不写 task_result、不 ack、不 publishRetry，任务停在 running', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(conn, taskId, 'p');

    // 模拟 broker 断线：第一次 llm.complete 期间 abort 并抛 AbortError（真实断线就是这样）。
    const controller = new AbortController();
    let calls = 0;
    const abortingLLM: LLMClient = {
      async complete(): Promise<LLMResult> {
        calls += 1;
        controller.abort();
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      },
    };

    const lc = createLifecycle({
      db,
      redis,
      store,
      driver,
      queue,
      llm: abortingLLM,
      filesBaseUrl: 'http://127.0.0.1:8088/p',
      capacity: TEST_CAPACITY,
      agent: { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
      getSignal: () => controller.signal,
    });

    const d = fakeDelivery(taskId, 'site', 1);
    const result = await lc.handle(d.delivery);

    // 失败时给出分支线索：retry 而 calls=0 说明根本没跑 agent（沙箱没建起来，多半是容量/创建失败），
    // retry 而 calls=1 才是 abort 被误判成普通失败（issue #24 的真 bug）。
    expect(
      result.outcome,
      `outcome=${result.outcome} reason=${result.reason ?? '-'} llmCalls=${calls} ` +
        `retryPublished=${published.filter((p) => p.body && (p.body as { taskId?: string }).taskId === taskId).length}`,
    ).toBe('aborted');
    expect(calls).toBe(1); // 只发了一次请求就中止，没有继续重试

    // 关键断言：DB 仍是 running（不是 canceled / failed / queued）
    expect((await taskStatus(conn, taskId))?.status).toBe('running');

    // 没有写 assistant 的 task_result 消息
    const [msgs] = await conn.query<mysql.RowDataPacket[]>(
      "SELECT role, content FROM messages WHERE task_id = ? AND role = 'assistant'",
      [taskId],
    );
    expect(msgs).toHaveLength(0);

    // 没有 ack，也没有投 retry
    expect(d.calls).toEqual([]);
    expect(published.filter((p) => p.body && (p.body as { taskId?: string }).taskId === taskId)).toHaveLength(0);

    // 沙箱仍被销毁（finally 的责任）
    expect(await driver.countContainers()).toBe(0);
  }, 240_000);

  it('用户取消不受中止逻辑影响：cancel 标记仍然写成 canceled 终态', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(conn, taskId, 'p');
    const raw = new Redis(REDIS_URL);
    await raw.set(`cancel:${taskId}`, '1', 'EX', 60);
    await raw.quit();

    // signal 没 abort，只有 cancel 标记 → 应该是 canceled，不是 aborted
    const lc = lifecycleFor(successScript());
    const d = fakeDelivery(taskId, 'site', 1);
    const result = await lc.handle(d.delivery);

    expect(result.outcome).toBe('canceled');
    expect((await taskStatus(conn, taskId))?.status).toBe('canceled');
    expect(d.calls).toEqual(['ack']);
  }, 240_000);

  it('崩溃重投计入尝试次数：连续 redeliver 到上限后 failed（不再无限重跑）', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(conn, taskId, 'p');
    const lc = lifecycleFor(failingLLM);

    // 真 MySQL 验证 SQL 语义：GREATEST(attempt, 消息) + 1
    //   消息 attempt 一直是 1（broker 原样重投崩溃那条），每一次接管都把库里的 attempt 推进
    const seen: Array<{ status?: unknown; attempt?: unknown }> = [];
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i++) {
      const d = fakeDelivery(taskId, 'site', 1, true);
      outcomes.push((await lc.handle(d.delivery)).outcome);
      seen.push(await taskStatus(conn, taskId) ?? {});
      expect(d.calls).toEqual(['ack']);
    }

    // attempt 每次都 +1：1 → 2 → 3 → 4（最后一次超限）
    expect(seen.map((r) => Number(r.attempt))).toEqual([2, 3, 4]);
    expect(outcomes).toEqual(['retry', 'retry', 'failed']);

    const row = await taskStatus(conn, taskId);
    expect(row?.status).toBe('failed');
    expect(String(row?.error)).toContain('自动重做');
    // 库里 attempt 停在超限前的那次（4），不会被反复重投继续推高
    expect(Number(row?.attempt)).toBe(4);
  }, 240_000);

  it('重投接管不动业务重试的额度：消息 attempt 更大时取消息值 + 1', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(conn, taskId, 'p');
    const lc = lifecycleFor(failingLLM);

    // 业务重试已经推到 attempt=2（库里 2），然后这次是崩溃重投（消息也是 2）
    await db.markRunning(taskId, { attempt: 2 });
    await db.requeueTask(taskId);
    const d = fakeDelivery(taskId, 'site', 2, true);
    await lc.handle(d.delivery);

    // GREATEST(2, 2) + 1 = 3，而不是 GREATEST(2,2)=2（那会白吃一次额度）
    expect(Number((await taskStatus(conn, taskId))?.attempt)).toBe(3);
  }, 240_000);

  it('getHistory 取最近的 HISTORY_LIMIT 条（长会话里最新的消息一定在，且按时间正序）', async () => {
    const taskId = ulid().toLowerCase();
    const { conversationId } = await insertTask(conn, taskId, '第 0 条');
    // 任务的 created_at 往后挪，保证后面插入的消息都算「本任务之前」
    await conn.query('UPDATE tasks SET created_at = NOW() + INTERVAL 1 MINUTE WHERE id = ?', [taskId]);
    const total = HISTORY_LIMIT + 50;
    for (let i = 1; i < total; i++) {
      await conn.query('INSERT INTO messages (conversation_id, task_id, role, content) VALUES (?, NULL, ?, ?)', [
        conversationId,
        'user',
        JSON.stringify({ type: 'text', text: `第 ${i} 条` }),
      ]);
    }
    const history = await db.getHistory(taskId);
    const texts = history.map((h) => (h.content as { text: string }).text);
    expect(texts).toHaveLength(HISTORY_LIMIT);
    expect(texts.at(-1)).toBe(`第 ${total - 1} 条`);
    expect(texts[0]).toBe(`第 ${total - HISTORY_LIMIT} 条`);
  });
});

function todayKey(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}
