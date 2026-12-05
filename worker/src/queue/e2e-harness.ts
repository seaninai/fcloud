// issue #32 用的共享夹具：真环境（MySQL / Redis / RabbitMQ / S3 / Docker）下的公共装配，
// 让三条新路径（同会话第二轮、视频任务、运行中取消）各写各的用例，不重复这些样板。
import { ulid } from 'ulid';
import mysql from 'mysql2/promise';
import { BUCKETS, taskMessage, type TaskType } from '@fcloud/shared';
import { createDb, type Db } from '../db/mysql.js';
import { createRedis, type RedisClient } from '../db/redis.js';
import { createObjectStore, type ObjectStore } from '../storage/s3.js';
import { createQueue, type QueueClient, type Delivery } from './rabbit.js';
import { DockerSandboxDriver } from '../sandbox/docker.js';
import type { LLMClient, LLMRequest, LLMResult } from '../llm/types.js';

export const MYSQL_URL = 'mysql://fcloud:fcloud@127.0.0.1:3306/fcloud';
export const REDIS_URL = 'redis://127.0.0.1:6379';
export const AMQP_URL = 'amqp://fcloud:fcloud@127.0.0.1:5672';
export const S3 = {
  endpoint: 'http://127.0.0.1:9000',
  accessKey: 'fclouddev',
  secretKey: 'fclouddev-secret',
  region: 'us-east-1',
};
export const IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'node:22-bookworm';

/**
 * 按调用次数给不同回复的假 LLM（最后一次回复可重复）。
 *
 * 记录每次请求（`requests`），让用例可以断言「模型实际看到了什么」——
 * 比如 issue #81 要验证第二轮的首个请求里确实带了第一轮的工程笔记。
 */
export function scriptedLLM(script: Array<(n: number) => LLMResult>): LLMClient & { requests: LLMRequest[] } {
  let n = 0;
  const requests: LLMRequest[] = [];
  return {
    requests,
    async complete(req: LLMRequest): Promise<LLMResult> {
      requests.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
      const fn = script[Math.min(n, script.length - 1)]!;
      n += 1;
      return fn(n);
    },
  };
}

export const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
  id,
  type: 'function' as const,
  function: { name, arguments: JSON.stringify(args) },
});

/** 造一条 queued 任务（含用户/会话/用户消息）。type 决定队列路由与 profile。 */
export async function insertTask(
  conn: mysql.Connection,
  // docx / xlsx（issue #44）也走这条夹具，方便集成测试直接造对应类型的任务。
  opts: { taskId: string; prompt: string; type?: 'site' | 'video' | 'docx' | 'xlsx'; conversationId?: string },
): Promise<{ userId: number; conversationId: string }> {
  const conversationId = opts.conversationId ?? ulid().toLowerCase();
  let userId: number;
  const [existing] = opts.conversationId
    ? await conn.query<mysql.RowDataPacket[]>('SELECT user_id FROM conversations WHERE id = ?', [conversationId])
    : [[] as mysql.RowDataPacket[]];
  if (existing.length > 0) {
    // 复用已有会话（同会话第二轮）：沿用原用户
    userId = Number((existing[0] as { user_id: number }).user_id);
  } else {
    const [userRes] = await conn.query<mysql.ResultSetHeader>(
      "INSERT INTO users (email, password_hash, role) VALUES (?, 'x', 'user')",
      [`int-${opts.taskId}@example.com`],
    );
    userId = userRes.insertId;
    await conn.query('INSERT INTO conversations (id, user_id, title) VALUES (?, ?, ?)', [conversationId, userId, '测试会话']);
  }
  await conn.query(
    "INSERT INTO tasks (id, conversation_id, user_id, type, status, prompt, attempt) VALUES (?, ?, ?, ?, 'queued', ?, 1)",
    [opts.taskId, conversationId, userId, opts.type ?? 'site', opts.prompt],
  );
  await conn.query('INSERT INTO messages (conversation_id, task_id, role, content) VALUES (?, ?, ?, ?)', [
    conversationId,
    opts.taskId,
    'user',
    JSON.stringify({ type: 'text', text: opts.prompt }),
  ]);
  return { userId, conversationId };
}

export async function taskStatus(
  conn: mysql.Connection,
  taskId: string,
): Promise<Record<string, unknown> | null> {
  const [rows] = await conn.query<mysql.RowDataPacket[]>(
    'SELECT status, url, error, tokens_in, tokens_out, attempt, type FROM tasks WHERE id = ?',
    [taskId],
  );
  return (rows[0] as Record<string, unknown>) ?? null;
}

/** 记录 ack 的 Delivery 壳：不需要真 broker 也能验证「ack 在写终态之后」。 */
export function fakeDelivery(taskId: string, type: TaskType = 'site', attempt = 1, redelivered = false) {
  const calls: string[] = [];
  const delivery: Delivery = {
    // 用 shared 的构造函数（issue #67），避免测试里再造一份消息格式
    message: taskMessage(taskId, type, attempt),
    raw: {} as Delivery['raw'],
    redelivered,
    ack: () => calls.push('ack'),
  };
  return { delivery, calls };
}

/** 记录 publishRetry / publishTask 的队列：真 RabbitMQ 客户端，但投递换成本地记录。 */
export function recordingQueue(onPublish: (queue: string, body: Record<string, unknown>) => void): QueueClient {
  const realQueue = createQueue(AMQP_URL, { prefetchTasks: 5 });
  return {
    ...realQueue,
    publishRetry: async (message) => {
      onPublish('fcloud.retry', message as unknown as Record<string, unknown>);
    },
    publishTask: async (message) => {
      // 真身按 type 路由：video 进 fcloud.render，其余进 fcloud.tasks（CONTRACTS §3）
      const queue = (message as { type?: string }).type === 'video' ? 'fcloud.render' : 'fcloud.tasks';
      onPublish(queue, message as unknown as Record<string, unknown>);
    },
  };
}

export interface Harness {
  conn: mysql.Connection;
  db: Db;
  redis: RedisClient;
  store: ObjectStore;
  /** 容器名用 fcloud-q 前缀，结束时由调用方清理。 */
  driver: DockerSandboxDriver;
  published: Array<{ queue: string; body: Record<string, unknown> }>;
  close(): Promise<void>;
}

/** 装配真依赖。maxContainers 调大 + 启动时清自己前缀的残留容器（issue #24 的教训）。 */
export async function setupHarness(): Promise<Harness> {
  const conn = await mysql.createConnection(MYSQL_URL);
  const db = createDb(MYSQL_URL);
  const redis = createRedis(REDIS_URL);
  const store = createObjectStore(S3);
  const driver = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-q', maxContainers: 32 });
  await driver.reapStale(0);
  const published: Array<{ queue: string; body: Record<string, unknown> }> = [];
  const queue = recordingQueue((queueName, body) => published.push({ queue: queueName, body }));
  await queue.assertQueues();

  return {
    conn,
    db,
    redis,
    store,
    driver,
    published,
    async close() {
      await queue.close();
      // 清掉本次跑出来的沙箱容器（只删本驱动 label，不碰别人的）
      await driver.reapStale(0);
      await db.close();
      await redis.close();
      store.close();
      await conn.end();
    },
  };
}

export { BUCKETS };
