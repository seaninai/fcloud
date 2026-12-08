// issue #77：按用户每日额度 —— 提交阶段就拒绝，且 A 超额不影响 B。
//
// 为什么单独一个文件：这里需要**自己的 app 实例**（用户额度调到很小），
// 而 conversations.int.test.ts 的 app 在 beforeAll 里以 2M 全站额度建好、供几十条用例共用。
// 两套实例共用同一个真 MySQL / Redis / RabbitMQ（都指向本地 Compose），用例各自只碰自己造的数据。
//
// 「放行」的用例要走到真的投递，所以和主集成测试一样需要一个 disposable vhost
// （与别的 worker / 环境分开，避免抢同一个队列里的消息）。
import { randomBytes } from 'node:crypto';
import { QUEUES, REDIS_KEYS } from '@fcloud/shared';
import type { Conversation } from '@fcloud/shared';
import type { Channel } from 'amqplib';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import type { Pool, ResultSetHeader } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { registerAuthRoutes } from './auth.js';
import { loadLocalEnvironment, parseMysqlConfig, parseRedisConfig } from './config.js';
import { DAILY_QUOTA_MESSAGE, registerConversationTaskRoutes } from './conversations.js';
import { createMysqlPool } from './mysql.js';
import { closeRabbitmq, getRabbitmq } from './rabbitmq.js';
import { createMysqlUploadStore } from './uploads.js';

interface FixtureUser {
  id: number;
  token: string;
}

const users = new Set<number>();
const redisKeys = new Set<string>();
const USER_LIMIT = 10;

let mysql: Pool;
let redis: Redis;
let queue: Channel;
let app: FastifyInstance;

function localUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Tests require valid local Compose URLs.');
  }
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Tests require local Compose services.');
  return url;
}

/** 今天的用户键日期（与实现同一个 UTC 口径）。 */
const todayKey = (): string => {
  const now = new Date();
  return `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
};

beforeAll(async () => {
  loadLocalEnvironment();
  const amqpUrl = process.env.FCLOUD_TEST_AMQP_URL;
  if (!amqpUrl || !/^\/fcloud-issue3-codex-[0-9a-f]{32}$/.test(localUrl(amqpUrl).pathname)) {
    throw new Error('FCLOUD_TEST_AMQP_URL must point to a disposable local RabbitMQ vhost.');
  }
  const mysqlUrl = localUrl(parseMysqlConfig(process.env).mysqlUrl);
  const redisUrl = localUrl(parseRedisConfig(process.env).redisUrl);
  mysql = createMysqlPool(mysqlUrl.href);
  redis = new Redis(redisUrl.href, { lazyConnect: true, retryStrategy: () => null });
  redis.on('error', () => {});
  await redis.connect();
  queue = await (await getRabbitmq(amqpUrl)).createChannel();
  await queue.assertQueue(QUEUES.tasks, { durable: true });
  await queue.purgeQueue(QUEUES.tasks);

  app = buildApp({ mysql: async () => {}, redis: async () => {}, rabbitmq: async () => {} });
  registerAuthRoutes(app, { mysql, redis, cookieSecure: false });
  registerConversationTaskRoutes(app, {
    mysql,
    redis,
    amqpUrl,
    llm: { baseUrl: '', apiKey: '', model: '', maxOutputTokens: 800 },
    dailyTokenBudget: 1_000_000, // 全站总闸：本文件里不触发
    dailyTokenBudgetPerUser: USER_LIMIT, // 用户额度：调小，方便一次就用满
    context: { contextWindow: 8_000, historyBudgetRatio: 0.5 },
    // 视觉输入不参与本文件；S3 未配置 → 对话回合只走文字
    uploads: { store: createMysqlUploadStore(mysql), signer: null },
  });
});

afterAll(async () => {
  try {
    await app?.close();
    await queue?.purgeQueue(QUEUES.tasks);
    for (const id of users) {
      await redis.del(REDIS_KEYS.tokensDailyPerUser(todayKey(), id), REDIS_KEYS.running(id));
      await mysql.execute('DELETE messages FROM messages JOIN conversations ON conversations.id = messages.conversation_id WHERE conversations.user_id = ?', [id]);
      await mysql.execute('DELETE FROM tasks WHERE user_id = ?', [id]);
      await mysql.execute('DELETE FROM conversations WHERE user_id = ?', [id]);
      await mysql.execute('DELETE FROM users WHERE id = ?', [id]);
    }
    if (redisKeys.size) await redis.del(...redisKeys);
  } finally {
    redis?.disconnect();
    await Promise.all([mysql?.end(), closeRabbitmq()]);
  }
});

async function seedUser(): Promise<FixtureUser> {
  const [result] = await mysql.execute<ResultSetHeader>('INSERT INTO users (email, password_hash) VALUES (?, ?)', [
    `budget-${randomBytes(8).toString('hex')}@example.test`, 'unused-test-hash',
  ]);
  const id = result.insertId;
  users.add(id);
  const token = randomBytes(32).toString('base64url');
  const key = REDIS_KEYS.authSession(token);
  redisKeys.add(key);
  await redis.set(key, JSON.stringify({ userId: id, role: 'user' }), 'EX', 120);
  return { id, token };
}

async function createConversation(user: FixtureUser): Promise<Conversation> {
  const response = await app.inject({ method: 'POST', url: '/api/conversations', cookies: { fc_sess: user.token }, payload: { title: 'Budget' } });
  expect(response.statusCode).toBe(201);
  return response.json<{ conversation: Conversation }>().conversation;
}

const submit = (user: FixtureUser, id: string) =>
  app.inject({
    method: 'POST',
    url: `/api/conversations/${id}/messages`,
    cookies: { fc_sess: user.token },
    payload: { text: '做一个番茄钟', taskType: 'site' },
  });

async function taskCount(userId: number): Promise<number> {
  const [rows] = await mysql.execute<Array<{ n: number } & import('mysql2/promise').RowDataPacket>>(
    'SELECT COUNT(*) AS n FROM tasks WHERE user_id = ?',
    [userId],
  );
  return Number(rows[0]?.n ?? 0);
}

describe('issue #77：按用户每日额度', () => {
  it('用户超额时提交被拒，且**没有新建任务**', async () => {
    const user = await seedUser();
    const { id } = await createConversation(user);
    // 把该用户今天的用量写到额度线上
    await redis.set(REDIS_KEYS.tokensDailyPerUser(todayKey(), user.id), String(USER_LIMIT));

    const before = await taskCount(user.id);
    const response = await submit(user, id);

    expect(response.statusCode).toBe(429);
    const body = response.json<{ error: { code: string; message: string } }>();
    expect(body.error.code).toBe('DAILY_QUOTA_EXCEEDED');
    expect(body.error.message).toBe(DAILY_QUOTA_MESSAGE);
    expect(DAILY_QUOTA_MESSAGE).toBe('今天的额度用完了，明天再来吧。');
    // 关键：任务没有被创建（不是「建了再失败」）
    expect(await taskCount(user.id)).toBe(before);
  });

  it('A 超额不影响 B：B 的提交照常 202 并建任务', async () => {
    const a = await seedUser();
    const b = await seedUser();
    const convA = await createConversation(a);
    const convB = await createConversation(b);

    // A 用满自己的额度；B 没有任何用量
    await redis.set(REDIS_KEYS.tokensDailyPerUser(todayKey(), a.id), String(USER_LIMIT));

    expect((await submit(a, convA.id)).statusCode).toBe(429);

    const ok = await submit(b, convB.id);
    expect(ok.statusCode, `B 不该被 A 的额度影响：${ok.body}`).toBe(202);
    expect(await taskCount(b.id)).toBe(1);
  });

  it('额度没用完时正常建任务（差 1 个 token 也放行）', async () => {
    const user = await seedUser();
    const { id } = await createConversation(user);
    await redis.set(REDIS_KEYS.tokensDailyPerUser(todayKey(), user.id), String(USER_LIMIT - 1));

    const response = await submit(user, id);
    expect(response.statusCode).toBe(202);
    expect(await taskCount(user.id)).toBe(1);
  });

  it('昨天的用量不影响今天（跨天重置）', async () => {
    const user = await seedUser();
    const { id } = await createConversation(user);
    // 伪造一条「昨天用满」的记录
    await redis.set(REDIS_KEYS.tokensDailyPerUser('19990101', user.id), String(USER_LIMIT));

    const response = await submit(user, id);
    expect(response.statusCode, `昨天的键不该影响今天：${response.body}`).toBe(202);
  });
});
