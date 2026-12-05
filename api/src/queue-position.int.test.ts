import { randomBytes } from 'node:crypto';
import { REDIS_KEYS } from '@fcloud/shared';
import type { TaskStatus, TaskType } from '@fcloud/shared';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, ResultSetHeader } from 'mysql2/promise';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { registerAuthRoutes } from './auth.js';
import { loadLocalEnvironment, parseMysqlConfig } from './config.js';
import { createMysqlPool } from './mysql.js';
import { registerQueuePositionRoutes } from './queue-position.js';
import { closeRedis, getRedis } from './redis.js';
import { withTimeout } from './timeout.js';

const fixtureId = randomBytes(6).toString('hex');
const userEmails = new Set<string>();
const sessionKeys = new Set<string>();
const taskIds = new Set<string>();
const conversationIds = new Set<string>();

let mysql: Pool;
let redis: Redis;
let app: FastifyInstance;
let owner: { id: number; cookie: string; conversationId: string };
let other: { id: number; cookie: string; conversationId: string };
let seq = 0;

async function seedUser(name: string) {
  const email = `queue-int-${fixtureId}-${name}@example.invalid`;
  userEmails.add(email);
  const [result] = await mysql.execute<ResultSetHeader>(
    'INSERT INTO users (email, password_hash, role) VALUES (?, ?, ?)', [email, 'unused-integration-fixture', 'user'],
  );
  const token = randomBytes(32).toString('base64url');
  const key = REDIS_KEYS.authSession(token);
  sessionKeys.add(key);
  await redis.set(key, JSON.stringify({ userId: result.insertId, role: 'user' }), 'EX', 120);
  const conversationId = `0000000000${fixtureId}${name === 'owner' ? '0001' : '0002'}`;
  conversationIds.add(conversationId);
  await mysql.execute('INSERT INTO conversations (id, user_id) VALUES (?, ?)', [conversationId, result.insertId]);
  return { id: result.insertId, cookie: `fc_sess=${token}`, conversationId };
}

async function seedTask(user: typeof owner, type: TaskType, status: TaskStatus, createdAt: string): Promise<string> {
  seq += 1;
  const id = `0000000000${fixtureId}${String(1000 + seq)}`;
  taskIds.add(id);
  await mysql.execute(
    `INSERT INTO tasks (id, conversation_id, user_id, type, status, prompt, created_at)
     VALUES (?, ?, ?, ?, ?, 'queue position fixture', ?)`,
    [id, user.conversationId, user.id, type, status, new Date(createdAt)],
  );
  return id;
}

async function position(id: string, cookie = owner.cookie) {
  return app.inject({ url: `/api/tasks/${id}/queue`, headers: { cookie } });
}

beforeAll(async () => {
  loadLocalEnvironment();
  const { mysqlUrl } = parseMysqlConfig(process.env);
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) throw new Error('REDIS_URL is required for integration tests.');
  mysql = createMysqlPool(mysqlUrl);
  redis = getRedis(redisUrl);
  if (redis.status !== 'ready') await withTimeout(new Promise<void>((resolve) => redis.once('ready', resolve)), 5000);
  app = buildApp({ mysql: () => mysql.query('SELECT 1'), redis: () => redis.ping(), rabbitmq: async () => {} });
  registerAuthRoutes(app, { mysql, redis, cookieSecure: true });
  registerQueuePositionRoutes(app, { mysql, redis });
  owner = await seedUser('owner');
  other = await seedUser('other');
});

afterAll(async () => {
  try {
    await app?.close();
    for (const id of taskIds) await mysql.execute('DELETE FROM tasks WHERE id = ?', [id]);
    for (const id of conversationIds) await mysql.execute('DELETE FROM conversations WHERE id = ?', [id]);
    for (const email of userEmails) await mysql.execute('DELETE FROM users WHERE email = ?', [email]);
    if (sessionKeys.size) await redis.del([...sessionKeys]);
  } finally {
    await Promise.allSettled([mysql?.end(), closeRedis()]);
  }
});

it('同队列按创建时间数前面的排队任务；别人的任务也算，但只返回数字', async () => {
  // 时间放在 2041 年，排在库里所有真实任务之后；断言用相对差值，不受其它数据影响
  const first = await seedTask(other, 'site', 'queued', '2041-01-01T00:00:01.000Z');
  await seedTask(other, 'video', 'queued', '2041-01-01T00:00:02.000Z'); // 另一个队列，不计
  await seedTask(owner, 'site', 'running', '2041-01-01T00:00:03.000Z'); // 已开始，不计
  await seedTask(owner, 'docx', 'queued', '2041-01-01T00:00:04.000Z');
  const third = await seedTask(owner, 'xlsx', 'queued', '2041-01-01T00:00:05.000Z');

  const base = (await position(first, other.cookie)).json<{ position: number }>().position;
  const response = await position(third);
  expect(response.statusCode).toBe(200);
  const body = response.json<Record<string, unknown>>();
  expect(Object.keys(body).sort()).toEqual(['etaMinutes', 'position']);
  expect(body.position).toBe(base + 2);
});

it('video 只和 video 比', async () => {
  const a = await seedTask(other, 'video', 'queued', '2041-02-01T00:00:01.000Z');
  await seedTask(other, 'site', 'queued', '2041-02-01T00:00:02.000Z');
  const b = await seedTask(owner, 'video', 'queued', '2041-02-01T00:00:03.000Z');
  const base = (await position(a, other.cookie)).json<{ position: number }>().position;
  expect((await position(b)).json<{ position: number }>().position).toBe(base + 1);
});

it('不在排队时 position 为 null；别人的任务 404；未登录 401', async () => {
  const running = await seedTask(owner, 'site', 'running', '2041-03-01T00:00:00.000Z');
  expect((await position(running)).json()).toEqual({ position: null, etaMinutes: null });
  const theirs = await seedTask(other, 'site', 'queued', '2041-03-01T00:00:01.000Z');
  expect((await position(theirs)).statusCode).toBe(404);
  expect((await app.inject({ url: `/api/tasks/${theirs}/queue` })).statusCode).toBe(401);
});
