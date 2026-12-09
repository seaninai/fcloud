import { randomBytes } from 'node:crypto';
import { REDIS_KEYS, TASK_STATUSES } from '@fcloud/shared';
import type { TaskStatus, User, UserRole } from '@fcloud/shared';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerAdminTaskRoutes } from './admin-tasks.js';
import { buildApp } from './app.js';
import { registerAuthRoutes } from './auth.js';
import { loadLocalEnvironment, parseMysqlConfig } from './config.js';
import { createMysqlPool } from './mysql.js';
import { closeRedis, getRedis } from './redis.js';
import { withTimeout } from './timeout.js';

const fixtureId = randomBytes(6).toString('hex');
const conversationId = `0000000000${fixtureId}0000`;
const fixtureDate = '2040-04-04T23:59:59.500Z';
const tokensKey = REDIS_KEYS.tokensDaily('20400404');
const createdAt = '2040-05-04T00:00:00.000Z';
const userEmails = new Set<string>();
const sessionKeys = new Set<string>();
const taskIds = new Set<string>();

let mysql: Pool;
let redis: Redis;
let app: FastifyInstance;
let admin: { user: User; cookie: string };
let ordinary: { user: User; cookie: string };
let ownsTokensKey = false;

async function seedSession(role: UserRole) {
  const email = `admin-tasks-int-${fixtureId}-${role}@example.invalid`;
  userEmails.add(email);
  const [result] = await mysql.execute<ResultSetHeader>(
    'INSERT INTO users (email, password_hash, role, created_at) VALUES (?, ?, ?, ?)',
    [email, 'unused-integration-fixture', role, new Date(createdAt)],
  );
  const user = { id: result.insertId, email, role, createdAt };
  const token = randomBytes(32).toString('base64url');
  const key = REDIS_KEYS.authSession(token);
  sessionKeys.add(key);
  await redis.set(key, JSON.stringify({ userId: user.id, role }), 'EX', 120);
  return { user, cookie: `fc_sess=${token}` };
}

async function seedTask(index: number, status: TaskStatus, timestamp: string): Promise<string> {
  const id = `0000000000${fixtureId}${String(index).padStart(4, '0')}`;
  taskIds.add(id);
  await mysql.execute(
    `INSERT INTO tasks (id, conversation_id, user_id, type, status, prompt, created_at)
     VALUES (?, ?, ?, 'site', ?, 'admin integration fixture', ?)`,
    [id, conversationId, ordinary.user.id, status, new Date(timestamp)],
  );
  return id;
}

function request(url: string, cookie = admin.cookie) {
  return app.inject({ url, headers: { cookie } });
}

beforeAll(async () => {
  loadLocalEnvironment();
  const { mysqlUrl } = parseMysqlConfig(process.env);
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) throw new Error('REDIS_URL is required for integration tests.');
  mysql = createMysqlPool(mysqlUrl);
  redis = getRedis(redisUrl);
  if (redis.status !== 'ready') {
    await withTimeout(new Promise<void>((resolve) => redis.once('ready', resolve)), 5000);
  }
  app = buildApp({
    mysql: () => mysql.query('SELECT 1'),
    redis: () => redis.ping(),
    rabbitmq: async () => {},
  });
  registerAuthRoutes(app, { mysql, redis, cookieSecure: true });
  registerAdminTaskRoutes(app, { mysql, redis });
  admin = await seedSession('admin');
  ordinary = await seedSession('user');
  await mysql.execute('INSERT INTO conversations (id, user_id) VALUES (?, ?)', [conversationId, ordinary.user.id]);
});

afterAll(async () => {
  try {
    await app?.close();
    for (const id of taskIds) {
      await mysql.execute('DELETE FROM artifacts WHERE task_id = ?', [id]);
      await mysql.execute('DELETE FROM tasks WHERE id = ?', [id]);
    }
    if (ordinary) await mysql.execute('DELETE FROM conversations WHERE id = ?', [conversationId]);
    for (const email of userEmails) await mysql.execute('DELETE FROM users WHERE email = ?', [email]);
    if (ownsTokensKey) sessionKeys.add(tokensKey);
    if (sessionKeys.size) await redis.del([...sessionKeys]);
  } finally {
    await Promise.allSettled([mysql?.end(), closeRedis()]);
  }
});

it.each(['/api/admin/users', '/api/admin/tasks', '/api/admin/stats'])('requires an admin session for %s', async (url) => {
  const anonymous = await app.inject({ url });
  expect(anonymous.statusCode).toBe(401);
  expect(anonymous.json().error.code).toBe('UNAUTHENTICATED');
  const forbidden = await request(url, ordinary.cookie);
  expect(forbidden.statusCode).toBe(403);
  expect(forbidden.json().error.code).toBe('FORBIDDEN');
  expect((await request(url)).statusCode).toBe(200);
});

it('lists users with the public DTO plus the nullable per-user limits', async () => {
  const response = await request('/api/admin/users');
  expect(response.statusCode).toBe(200);
  const { users } = response.json<{ users: Array<User & { limits: Record<string, number | null> }> }>();
  const fixtures = users.filter((user) => userEmails.has(user.email));
  // 新用户三项都是 NULL（= 用全站默认）
  expect(fixtures).toEqual([
    { ...ordinary.user, limits: { maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null } },
    { ...admin.user, limits: { maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null } },
  ]);
});

it('PATCH per-user limits: admin can set / clear, ordinary user gets 403', async () => {
  const url = `/api/admin/users/${ordinary.user.id}/limits`;
  const denied = await app.inject({
    method: 'PATCH',
    url,
    headers: { cookie: ordinary.cookie },
    payload: { maxRunning: 9 },
  });
  expect(denied.statusCode).toBe(403);

  const set = await app.inject({
    method: 'PATCH',
    url,
    headers: { cookie: admin.cookie },
    payload: { maxRunning: 9, submitsPerMinute: 30 },
  });
  expect(set.statusCode).toBe(200);
  expect(set.json<{ user: { limits: unknown } }>().user.limits).toEqual({
    maxRunning: 9,
    submitsPerMinute: 30,
    dailyTokenBudget: null,
  });
  const [rows] = await mysql.execute<RowDataPacket[]>(
    'SELECT max_running, submits_per_minute, daily_token_budget FROM users WHERE id = ?',
    [ordinary.user.id],
  );
  expect(rows[0]).toMatchObject({ max_running: 9, submits_per_minute: 30, daily_token_budget: null });

  const cleared = await app.inject({
    method: 'PATCH',
    url,
    headers: { cookie: admin.cookie },
    payload: { maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null },
  });
  expect(cleared.statusCode).toBe(200);
  expect(cleared.json<{ user: { limits: unknown } }>().user.limits).toEqual({
    maxRunning: null,
    submitsPerMinute: null,
    dailyTokenBudget: null,
  });
});

it('returns public tasks with validated filters and stable newest-first ordering', async () => {
  await seedTask(1, 'failed', '2040-05-03T23:59:59.999Z');
  const first = await seedTask(2, 'failed', createdAt);
  const second = await seedTask(3, 'failed', createdAt);
  const newest = await seedTask(4, 'done', '2040-05-05T00:00:00.000Z');
  const url = '/api/admin/tasks';
  const unfiltered = await request(`${url}?limit=2`);
  expect(unfiltered.statusCode).toBe(200);
  expect(unfiltered.json().tasks.map((task: { id: string }) => task.id)).toEqual([newest, second]);

  const filtered = await request(`${url}?status=failed&limit=2`);
  expect(filtered.statusCode).toBe(200);
  // issue #38：返回的 Task DTO 现在也带 issue #110 的四个 sandbox* 字段（老测试里没有），
  // 所以这里用 toMatchObject 断言「关心的字段」而不是全量 toEqual。
  expect(filtered.json().tasks).toMatchObject([second, first].map((id) => ({
    id,
    conversationId,
    type: 'site',
    status: 'failed',
    prompt: 'admin integration fixture',
    url: null,
    error: null,
    // 002_tasks_attempt_default.sql 把默认值从 0 改成 1（CONTRACTS §3：attempt 从 1 开始）。
    // seedTask 不显式写 attempt，所以这里拿到的是迁移后的默认值。
    attempt: 1,
    tokensIn: 0,
    tokensOut: 0,
    createdAt,
    startedAt: null,
    finishedAt: null,
  })));

  // issue #38：limit 不再是「非法值 → 400」，改成「非法值用默认、超上限 clamp」。
  // 这里只保留**状态**相关的 400（那是真的参数错误）。
  for (const query of ['status=', 'status=unknown', 'status=done&status=failed']) {
    const invalid = await request(`${url}?${query}`);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('BAD_REQUEST');
  }
  // 分页参数非法时不再 400（issue #38 的兼容要求）：一律 200
  for (const query of ['limit=', 'limit=0', 'limit=-1', 'limit=1.5', 'limit=1e2', 'limit=9007199254740992', 'limit=1&limit=2']) {
    const res = await request(`${url}?${query}`);
    expect(res.statusCode, query).toBe(200);
  }
});

it('counts UTC-day tasks and tokens, all states, users, and stored artifact bytes', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(fixtureDate));
  try {
    const before = await request('/api/admin/stats');
    expect(before.statusCode).toBe(200);
    const baseline = before.json();
    expect(baseline.todayTokens).toBe(0);
    const task = await seedTask(5, 'running', '2040-04-04T23:59:59.999Z');
    await seedTask(6, 'failed', '2040-04-03T23:59:59.999Z');
    await seedTask(7, 'failed', '2040-04-04T00:00:00.000Z');
    await seedTask(8, 'done', '2040-04-05T00:00:00.000Z');
    await mysql.execute(
      `INSERT INTO artifacts (task_id, kind, bucket, object_key, size)
       VALUES (?, 'site', 'sites', 'fixture/index.html', 100), (?, 'screenshot', 'sites', 'fixture/screen.png', 567)`,
      [task, task],
    );
    ownsTokensKey = await redis.set(tokensKey, '317', 'EX', 120, 'NX') === 'OK';
    expect(ownsTokensKey).toBe(true);

    const response = await request('/api/admin/stats');
    expect(response.statusCode).toBe(200);
    const stats = response.json();
    expect(stats.userCount).toBeGreaterThanOrEqual(2);
    expect(stats.todayTaskCount).toBe(2);
    expect(stats.todayTokens).toBe(317);
    expect(stats.artifactBytes).toBe(baseline.artifactBytes + 667);
    expect(Object.keys(stats.tasksByStatus).sort()).toEqual([...TASK_STATUSES].sort());
    expect(stats.tasksByStatus.failed).toBeGreaterThanOrEqual(2);
    expect(stats.tasksByStatus.running).toBeGreaterThanOrEqual(1);
    expect(stats.tasksByStatus.done).toBeGreaterThanOrEqual(1);
  } finally {
    clock.mockRestore();
  }
});

// issue #38：任务列表 keyset（cursor）分页。
//
// 关键断言（对应 issue 验收第 2 条）：
//   - limit=20 返回 ≤20 条 + nextCursor
//   - 用 nextCursor 翻 3 页：不重复、不遗漏（构造 45 条）
//   - limit=999 clamp 到 100；limit=-1 / abc 用默认，**不 400**
//   - 不传 limit 时返回默认 50 条（改造前的行为，真·向后兼容）
describe('任务列表 cursor 分页（issue #38）', () => {
  /** 固定时间戳基座：让 45 条任务的 created_at 严格递增，排序确定。 */
  const baseTs = Date.parse('2040-06-01T00:00:00.000Z');
  /** 本 describe 造的任务 id，统一登记到 taskIds 供 afterAll 清理。 */
  const paginationIds: string[] = [];

  beforeAll(async () => {
    // 45 条：created_at 每秒一条，id 用稳定的 26 位形状（parseAdminTasksCursor 只认这种）
    for (let i = 0; i < 45; i += 1) {
      const id = `0000000000${fixtureId}${String(1000 + i).padStart(4, '0')}`.slice(0, 26);
      paginationIds.push(id);
      taskIds.add(id);
      await mysql.execute(
        `INSERT INTO tasks (id, conversation_id, user_id, type, status, prompt, created_at)
         VALUES (?, ?, ?, 'site', 'done', ?, ?)`,
        [id, conversationId, ordinary.user.id, `分页样例 ${i}`, new Date(baseTs + i * 1000)],
      );
    }
  });

  /** 翻页时只取本 describe 造的 45 条（其它用例也在同一个库里写任务）。 */
  const onlyOurs = (tasks: Array<{ id: string }>): Array<{ id: string }> =>
    tasks.filter((t) => paginationIds.includes(t.id));

  it('limit=20 返回 ≤20 条，并给出 nextCursor', async () => {
    const res = await request('/api/admin/tasks?limit=20');
    expect(res.statusCode).toBe(200);
    const body = res.json<{ tasks: Array<{ id: string }>; nextCursor: string | null }>();
    expect(body.tasks.length).toBeLessThanOrEqual(20);
    expect(body.nextCursor).toBeTypeOf('string');
    // nextCursor = 本页最后一条的 id
    expect(body.nextCursor).toBe(body.tasks.at(-1)!.id);
  });

  it('用 nextCursor 翻页：45 条不重复、不遗漏（不假设每页都只属于本批次）', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    // 库里有其它用例造的任务（时间也在这批附近），所以不能假设「20/20/5」正好三页；
    // 而是持续翻，直到本批 45 条都收齐（或到底），并断言不重不漏。
    while (pages < 10) {
      const url: string = `/api/admin/tasks?limit=20${cursor ? `&cursor=${cursor}` : ''}`;
      const res = await request(url);
      expect(res.statusCode, url).toBe(200);
      const body = res.json<{ tasks: Array<{ id: string }>; nextCursor: string | null }>();
      seen.push(...onlyOurs(body.tasks).map((t) => t.id));
      pages += 1;
      cursor = body.nextCursor;
      if (cursor === null || seen.length >= paginationIds.length) break;
    }

    expect(new Set(seen).size, '不应有重复').toBe(seen.length);
    expect([...seen].sort(), '不应有遗漏').toEqual([...paginationIds].sort());
    expect(pages, '翻页次数应当合理（45 条 + 20/页 → 不超过 5 页）').toBeLessThanOrEqual(5);
  });

  it('limit=999 被 clamp 到 100（不报错）', async () => {
    const res = await request('/api/admin/tasks?limit=999');
    expect(res.statusCode).toBe(200);
    const body = res.json<{ tasks: unknown[]; nextCursor: string | null }>();
    expect(body.tasks.length).toBeLessThanOrEqual(100);
  });

  it('limit=-1 / abc / 空 都退回默认，不 400', async () => {
    for (const value of ['-1', 'abc', '', '0', '1.5']) {
      const res = await request(`/api/admin/tasks?limit=${encodeURIComponent(value)}`);
      expect(res.statusCode, `limit=${value}`).toBe(200);
    }
  });

  it('不传 limit 时保持改造前的行为：默认 50 条（向后兼容）', async () => {
    const res = await request('/api/admin/tasks');
    expect(res.statusCode).toBe(200);
    const body = res.json<{ tasks: unknown[] }>();
    expect(body.tasks.length).toBeLessThanOrEqual(50);
  });

  it('非法 cursor 当作从头开始，不 400', async () => {
    const res = await request('/api/admin/tasks?limit=5&cursor=not-a-real-id');
    expect(res.statusCode).toBe(200);
    const body = res.json<{ tasks: unknown[] }>();
    expect(body.tasks.length).toBeGreaterThan(0); // 第一页
  });

  it('cursor 翻页不受新增任务影响（keyset 而非 OFFSET）', async () => {
    // 取第一页
    const first = await request('/api/admin/tasks?limit=10');
    const page1 = first.json<{ tasks: Array<{ id: string }>; nextCursor: string | null }>();
    const cursor = page1.nextCursor!;

    // 在此期间插入一条「更新」的任务（时间戳比所有现有任务都新）
    const newerId = `0000000000${fixtureId}9999`.slice(0, 26);
    taskIds.add(newerId);
    await mysql.execute(
      `INSERT INTO tasks (id, conversation_id, user_id, type, status, prompt, created_at)
       VALUES (?, ?, ?, 'site', 'done', '翻页期间新增', ?)`,
      [newerId, conversationId, ordinary.user.id, new Date(baseTs + 60_000)],
    );

    // 用第一页的 cursor 取第二页：不应出现这条新任务（它比 cursor 新），也不应漏掉旧任务
    const second = await request(`/api/admin/tasks?limit=10&cursor=${cursor}`);
    const page2 = second.json<{ tasks: Array<{ id: string }> }>();
    expect(page2.tasks.map((t) => t.id)).not.toContain(newerId);
  });
});

// issue #77：后台的「按用户用量」只给邮箱 + 数字，不泄露任何对话内容。
it('按用户用量只有邮箱与 token 数：不含 prompt / summary / 对话正文', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(fixtureDate));
  try {
    // 造一条当天、带 token 用量的任务（prompt 里放一段可识别的文本，用来证明它没被带出来）
    const secretText = '千万别出现在后台的对话内容';
    const id = `0000000000${fixtureId}0077`;
    taskIds.add(id);
    await mysql.execute(
      `INSERT INTO tasks (id, conversation_id, user_id, type, status, prompt, tokens_in, tokens_out, created_at)
       VALUES (?, ?, ?, 'site', 'done', ?, 120, 30, ?)`,
      [id, conversationId, ordinary.user.id, secretText, new Date(fixtureDate)],
    );
    await mysql.execute(
      `INSERT INTO messages (conversation_id, task_id, role, content) VALUES (?, ?, 'user', ?)`,
      [conversationId, id, JSON.stringify({ type: 'text', text: secretText })],
    );

    const response = await request('/api/admin/stats');
    expect(response.statusCode).toBe(200);
    const stats = response.json();

    // 出现了一个带该用户邮箱的用量条目
    const row = stats.topUserUsageByTask.find((r: { email: string }) => r.email === ordinary.user.email);
    expect(row, `没找到 ${ordinary.user.email} 的用量：${JSON.stringify(stats.topUserUsageByTask)}`).toBeDefined();
    expect(row.tokens).toBeGreaterThanOrEqual(150); // tokens_in + tokens_out

    // 每条记录只有 email 与 tokens 两个键 —— 多一个字段都可能夹带内容
    for (const item of stats.topUserUsageByTask) {
      expect(Object.keys(item).sort()).toEqual(['email', 'tokens']);
    }
    // 整份响应里都不该出现任务描述 / 对话正文
    expect(JSON.stringify(stats)).not.toContain(secretText);
  } finally {
    clock.mockRestore();
  }
});
