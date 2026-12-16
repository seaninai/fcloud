import { randomBytes } from 'node:crypto';
import { LIMITS, QUEUES, QUEUE_OPTIONS, REDIS_KEYS, TASK_TYPES, parseTaskMessage, queueForType } from '@fcloud/shared';
import type { Conversation, Message, Task, TaskMessage } from '@fcloud/shared';
import type { Channel } from 'amqplib';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { buildApp } from './app.js';
import { registerAuthRoutes } from './auth.js';
import { loadLocalEnvironment, parseMysqlConfig, parseRedisConfig } from './config.js';
import { registerConversationTaskRoutes } from './conversations.js';
import { registerProgressRoutes } from './progress.js';
import { registerTurnRoutes } from './turn-events.js';
import { createMysqlPool } from './mysql.js';
import { closeRabbitmq, getRabbitmq } from './rabbitmq.js';
import { startFakeLlm, type FakeLlm, type FakeReply } from './fake-llm.js';
import { chatMessageText } from './chat-llm.js';
import { createMysqlUploadStore } from './uploads.js';

interface FixtureUser {
  id: number;
  token: string;
}

const users = new Set<number>();
const redisKeys = new Set<string>();
/** issue #43：假 LLM 按调用序号回复；各用例通过 setScript() 设置自己的脚本（会重置游标）。 */
let fakeReplyScript: FakeReply[] = [];
const scriptCursor = { n: 0 };
function setScript(script: FakeReply[]): void {
  fakeReplyScript = script;
  scriptCursor.n = 0;
}
let mysql: Pool;
let redis: Redis;
let queue: Channel;
let app: FastifyInstance;
let fakeLlm: FakeLlm;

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
  // issue #43：对话回合要调 LLM。这里起一个本地假网关。
  // replyFor 每次请求时才读 fakeReplyScript，各用例用 setScript() 换脚本并重置游标。
  fakeLlm = await startFakeLlm(() => fakeReplyScript[scriptCursor.n++] ?? { deltas: ['（脚本用完了）'] });
  registerConversationTaskRoutes(app, {
    mysql,
    redis,
    amqpUrl,
    llm: { baseUrl: fakeLlm.baseUrl, apiKey: 'test-key', model: 'test-model', maxOutputTokens: 800 },
    dailyTokenBudget: 2_000_000,
    dailyTokenBudgetPerUser: 2_000_000,
    // issue #74：把上下文窗口调小，长会话用例才能在不插 200 轮数据的情况下触发裁剪
    // （8_000 × 0.5 = 4_000 估算 token 的历史预算）
    context: { contextWindow: 8_000, historyBudgetRatio: 0.5 },
    // 视觉输入：本文件不测图片，S3 未配置时按「只走文字」挂载（不伪造上传可用）
    uploads: { store: createMysqlUploadStore(mysql), signer: null },
  });
  registerTurnRoutes(app, { mysql, redis });
});

afterAll(async () => {
  try {
    await app?.close();
    await fakeLlm?.close();
    await queue?.purgeQueue(QUEUES.tasks);
    for (const id of users) {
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
    `conversation-${randomBytes(8).toString('hex')}@example.test`, 'unused-test-hash',
  ]);
  const id = result.insertId;
  users.add(id);
  const token = randomBytes(32).toString('base64url');
  const key = REDIS_KEYS.authSession(token);
  redisKeys.add(key);
  redisKeys.add(REDIS_KEYS.running(id));
  await redis.set(key, JSON.stringify({ userId: id, role: 'user' }), 'EX', 120);
  return { id, token };
}

async function createConversation(user: FixtureUser): Promise<Conversation> {
  const response = await app.inject({ method: 'POST', url: '/api/conversations', cookies: cookies(user), payload: { title: 'Integration' } });
  expect(response.statusCode).toBe(201);
  return response.json<{ conversation: Conversation }>().conversation;
}

/** 发消息带附件前要有 uploads 行；这里直接落一条，模拟浏览器已经 POST /api/uploads。 */
async function seedUpload(user: FixtureUser, name = 'a.txt'): Promise<string> {
  const id = ulid().toLowerCase();
  await mysql.execute(
    'INSERT INTO uploads (id, user_id, name, size, content_type, object_key) VALUES (?, ?, ?, ?, ?, ?)',
    [id, user.id, name, 7, 'text/plain', `${id}/${name}`],
  );
  return id;
}

function cookies(user: FixtureUser) {
  return { fc_sess: user.token };
}

function submit(user: FixtureUser, id: string, payload: { text: string; taskType?: Task['type']; uploadIds?: string[] }) {
  return app.inject({ method: 'POST', url: `/api/conversations/${id}/messages`, cookies: cookies(user), payload });
}

async function submitTask(user: FixtureUser, id: string): Promise<Task> {
  const response = await submit(user, id, { text: 'Build a site', taskType: 'site' });
  expect(response.statusCode).toBe(202);
  return response.json<{ task: Task }>().task;
}

function cancel(user: FixtureUser, id: string) {
  return app.inject({ method: 'POST', url: `/api/tasks/${id}/cancel`, cookies: cookies(user) });
}

// ---------- issue #43：对话回合 ----------

/** 等某个 turn 的 done 事件出现在 Redis 进度日志里（回合是后台跑的）。 */
async function waitTurnDone(turnId: string, timeoutMs = 5000): Promise<Array<{ kind: string; data: unknown }>> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const rows = await redis.lrange(REDIS_KEYS.progressLog(turnId), 0, -1);
    const events = rows.map((r) => JSON.parse(r) as { kind: string; data: unknown });
    if (events.some((e) => e.kind === 'done')) return events;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`turn ${turnId} 在 ${timeoutMs}ms 内没有 done 事件`);
}

it('persists linked messages and a queued task before sending a persistent TaskMessage to fcloud.tasks', async () => {
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  expect(id).toMatch(/^[0-7][0-9a-hjkmnp-tv-z]{25}$/);
  const uploadId = await seedUpload(owner);
  const sent = await submit(owner, id, { text: 'Build an example', taskType: 'site', uploadIds: [uploadId] });
  expect(sent.statusCode).toBe(202);
  const { message, task } = sent.json<{ message: Message; task: Task }>();
  expect(task.id).toMatch(/^[0-7][0-9a-hjkmnp-tv-z]{25}$/);
  expect(task).toMatchObject({ conversationId: id, status: 'queued', type: 'site', prompt: 'Build an example' });
  expect(message).toMatchObject({ conversationId: id, taskId: task.id, role: 'user', content: { type: 'text', text: 'Build an example' } });

  const [rows] = await mysql.execute<RowDataPacket[]>('SELECT conversation_id, user_id, type, status FROM tasks WHERE id = ?', [task.id]);
  expect(rows).toEqual([{ conversation_id: id, user_id: owner.id, type: 'site', status: 'queued' }]);
  const received = await queue.get('fcloud.tasks', { noAck: true });
  if (!received) throw new Error('RabbitMQ did not deliver the task.');
  const payload: TaskMessage = { v: 1, taskId: task.id, type: 'site', attempt: 1 };
  expect(JSON.parse(received.content.toString())).toEqual(payload);
  expect(received.fields.routingKey).toBe('fcloud.tasks');
  expect(received.properties.deliveryMode).toBe(2);

  const detail = await app.inject({ url: `/api/conversations/${id}`, cookies: cookies(owner) });
  expect(detail.statusCode).toBe(200);
  expect(detail.json()).toMatchObject({ tasks: [task], messages: [message, {
    taskId: task.id, role: 'user', content: { type: 'uploads', uploadIds: [uploadId] },
  }] });
});

it('拒绝引用别的用户的 uploadId（避免 worker 按 id 下载时跨用户读取）', async () => {
  const owner = await seedUser();
  const other = await seedUser();
  const { id } = await createConversation(owner);
  const otherUpload = await seedUpload(other);
  const rejected = await submit(owner, id, { text: 'Steal this', uploadIds: [otherUpload] });
  expect(rejected.statusCode).toBe(400);
  expect(rejected.json()).toMatchObject({ error: { code: 'BAD_REQUEST' } });
});

it('rejects a third active task and releases exactly one slot across concurrent queued cancellations', async () => {
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  const first = await submitTask(owner, id);
  const second = await submitTask(owner, id);
  const limited = await submit(owner, id, { text: 'Third', taskType: 'site' });
  expect(limited.statusCode).toBe(429);
  expect(limited.json()).toMatchObject({ error: { code: 'TOO_MANY_RUNNING' } });
  expect(await redis.get(REDIS_KEYS.running(owner.id))).toBe('2');

  const canceled = await Promise.all([cancel(owner, first.id), cancel(owner, first.id)]);
  expect(canceled.map((response) => response.statusCode).sort()).toEqual([200, 409]);
  expect(canceled.find((response) => response.statusCode === 200)?.json()).toMatchObject({ task: { status: 'canceled' } });
  expect(await redis.get(REDIS_KEYS.running(owner.id))).toBe('1');
  await submitTask(owner, id);
  expect(await redis.get(REDIS_KEYS.running(owner.id))).toBe('2');

  await mysql.execute("UPDATE tasks SET status = 'verifying' WHERE id = ?", [second.id]);
  redisKeys.add(REDIS_KEYS.cancel(second.id));
  const requested = await cancel(owner, second.id);
  expect(requested.statusCode).toBe(200);
  expect(requested.json()).toMatchObject({ task: { status: 'verifying' } });
  expect(await redis.get(REDIS_KEYS.cancel(second.id))).toBe('1');
  expect(await redis.get(REDIS_KEYS.running(owner.id))).toBe('2');
});

it('applies per-user limit overrides (max_running / submits_per_minute / daily_token_budget)', async () => {
  const utcDate = (now = new Date()): string =>
    `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;

  // 并发：max_running=3 → 前 3 个成功，第 4 个 429（频率上限同时提高，避免先撞 RATE_LIMITED）
  const concurrencyUser = await seedUser();
  await mysql.execute('UPDATE users SET max_running = 3, submits_per_minute = 100 WHERE id = ?', [concurrencyUser.id]);
  const concurrencyConv = await createConversation(concurrencyUser);
  for (let i = 0; i < 3; i += 1) await submitTask(concurrencyUser, concurrencyConv.id);
  const tooMany = await submit(concurrencyUser, concurrencyConv.id, { text: 'Fourth', taskType: 'site' });
  expect(tooMany.statusCode).toBe(429);
  expect(tooMany.json()).toMatchObject({ error: { code: 'TOO_MANY_RUNNING' } });

  // 频率：submits_per_minute=1 → 第 2 个 429 RATE_LIMITED（并发上限放宽，排除干扰）
  const rateUser = await seedUser();
  await mysql.execute('UPDATE users SET max_running = 10, submits_per_minute = 1 WHERE id = ?', [rateUser.id]);
  const rateConv = await createConversation(rateUser);
  await submitTask(rateUser, rateConv.id);
  const rateLimited = await submit(rateUser, rateConv.id, { text: 'Second', taskType: 'site' });
  expect(rateLimited.statusCode).toBe(429);
  expect(rateLimited.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });

  // 每日额度：daily_token_budget=100，当日已用 200 → 429 且不建任务
  const budgetUser = await seedUser();
  await mysql.execute('UPDATE users SET daily_token_budget = 100 WHERE id = ?', [budgetUser.id]);
  const budgetConv = await createConversation(budgetUser);
  const usageKey = REDIS_KEYS.tokensDailyPerUser(utcDate(), budgetUser.id);
  redisKeys.add(usageKey);
  await redis.set(usageKey, '200');
  const overBudget = await submit(budgetUser, budgetConv.id, { text: 'Over budget', taskType: 'site' });
  expect(overBudget.statusCode).toBe(429);
  expect(overBudget.json()).toMatchObject({ error: { code: 'DAILY_QUOTA_EXCEEDED' } });
  const [budgetTasks] = await mysql.execute<RowDataPacket[]>('SELECT id FROM tasks WHERE user_id = ?', [budgetUser.id]);
  expect(budgetTasks).toHaveLength(0);
});

it('preserves a replacement admitted after the canceled task committed and before its slot release', async () => {
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  const first = await submitTask(owner, id);
  const running = REDIS_KEYS.running(owner.id);
  const execute = mysql.execute.bind(mysql);
  let replacement: Task | undefined;
  const cancelUpdate = vi.spyOn(mysql, 'execute').mockImplementation(async (sql, values) => {
    const result = await execute(sql, values);
    const statement = typeof sql === 'string' ? sql : sql.sql;
    if (statement.includes("UPDATE tasks SET status = 'canceled'")) {
      replacement = await submitTask(owner, id);
    }
    return result;
  });
  try {
    const canceled = await cancel(owner, first.id);
    expect(canceled.statusCode).toBe(200);
    expect(canceled.json()).toMatchObject({ task: { status: 'canceled' } });
    expect(replacement?.status).toBe('queued');
    expect(await redis.get(running)).toBe('1');
  } finally {
    cancelUpdate.mockRestore();
  }
});

it('repairs a failed Redis release and admits exactly one of two concurrent submissions', async () => {
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  const other = await createConversation(owner);
  const first = await submitTask(owner, id);
  await submitTask(owner, other.id);
  const running = REDIS_KEYS.running(owner.id);
  const release = vi.spyOn(redis, 'eval').mockRejectedValueOnce(new Error('simulated Redis release failure'));
  try {
    const canceled = await cancel(owner, first.id);
    expect(canceled.statusCode).toBe(200);
    expect(canceled.json()).toMatchObject({ task: { status: 'canceled' } });
    expect(release).toHaveBeenCalledTimes(1);
    expect(await redis.get(running)).toBe('2');
  } finally {
    release.mockRestore();
  }

  const next = await Promise.all([
    submit(owner, id, { text: 'Replacement 1', taskType: 'site' }),
    submit(owner, other.id, { text: 'Replacement 2', taskType: 'site' }),
  ]);
  expect(next.map((response) => response.statusCode).sort()).toEqual([202, 429]);
  expect(next.find((response) => response.statusCode === 429)?.json()).toMatchObject({ error: { code: 'TOO_MANY_RUNNING' } });
  expect(await redis.get(running)).toBe('2');
});

it('rejects the seventh submission in the same UTC minute before allocating a task slot', async () => {
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  const key = REDIS_KEYS.rateLimitSubmit(owner.id, '204001022304');
  redisKeys.add(key);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2040-01-02T23:04:30Z'));
  try {
    await redis.set(key, LIMITS.submitsPerMinute, 'EX', 120);
    const limited = await submit(owner, id, { text: 'Seventh', taskType: 'site' });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    expect(await redis.get(key)).toBe(String(LIMITS.submitsPerMinute + 1));
    expect(await redis.get(REDIS_KEYS.running(owner.id))).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('hides other users’ conversations and tasks, and retains the owner’s task after soft deletion', async () => {
  const owner = await seedUser();
  const outsider = await seedUser();
  const { id } = await createConversation(owner);
  const task = await submitTask(owner, id);
  const otherList = await app.inject({ url: '/api/conversations', cookies: cookies(outsider) });
  expect(otherList.statusCode).toBe(200);
  expect(otherList.json()).toEqual({ conversations: [] });
  const inaccessible = await Promise.all([
    app.inject({ url: `/api/conversations/${id}`, cookies: cookies(outsider) }),
    app.inject({ method: 'DELETE', url: `/api/conversations/${id}`, cookies: cookies(outsider) }),
    submit(outsider, id, { text: 'Forbidden', taskType: 'site' }),
    app.inject({ url: `/api/tasks/${task.id}`, cookies: cookies(outsider) }),
    cancel(outsider, task.id),
  ]);
  for (const response of inaccessible) {
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  }

  const deleted = await app.inject({ method: 'DELETE', url: `/api/conversations/${id}`, cookies: cookies(owner) });
  expect(deleted.statusCode).toBe(204);
  const [rows] = await mysql.execute<RowDataPacket[]>('SELECT deleted_at FROM conversations WHERE id = ?', [id]);
  expect(rows[0]?.deleted_at).toBeInstanceOf(Date);
  const detail = await app.inject({ url: `/api/conversations/${id}`, cookies: cookies(owner) });
  expect(detail.statusCode).toBe(404);
  const ownTask = await app.inject({ url: `/api/tasks/${task.id}`, cookies: cookies(owner) });
  expect(ownTask.statusCode).toBe(200);
  expect(ownTask.json()).toEqual({ task });
});

it('marks a mandatory publish to the undeclared rendering queue failed and releases its slot', async () => {
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  await submitTask(owner, id);
  const failed = await submit(owner, id, { text: 'Render a video', taskType: 'video' });
  expect(failed.statusCode).toBe(503);
  expect(failed.json()).toMatchObject({ error: { code: 'TASK_ENQUEUE_FAILED' } });
  const [rows] = await mysql.execute<RowDataPacket[]>('SELECT id, status, finished_at FROM tasks WHERE conversation_id = ? AND type = ?', [id, 'video']);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ status: 'failed', finished_at: expect.any(Date) });
  expect(await redis.get(REDIS_KEYS.running(owner.id))).toBe('1');
  expect((await cancel(owner, rows[0]!.id)).statusCode).toBe(409);
  expect(await redis.get(REDIS_KEYS.running(owner.id))).toBe('1');
  await submitTask(owner, id);
  expect(await redis.get(REDIS_KEYS.running(owner.id))).toBe('2');
});

// ---------- issue #43：对话优先 ----------

it('「你好」只回文字：不建 task、不起沙箱、不占 running 配额', async () => {
  setScript([
    { deltas: ['你好', '！有什么', '可以帮你？'], usage: { promptTokens: 12, completionTokens: 9 } },
  ]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);

  const sent = await submit(owner, id, { text: '你好' }); // 注意：不带 taskType
  expect(sent.statusCode).toBe(202);
  const body = sent.json<{ message: Message; turn: { id: string; status: string; taskId: string | null } }>();
  expect(body.turn).toMatchObject({ conversationId: id, status: 'streaming', taskId: null });
  expect(body.message).toMatchObject({ conversationId: id, taskId: null, role: 'user', content: { type: 'text', text: '你好' } });

  const events = await waitTurnDone(body.turn.id);
  // 流式文本事件（CONTRACTS §5 新增的 kind:'text'）
  const texts = events.filter((e) => e.kind === 'text').map((e) => (e.data as { delta: string }).delta);
  expect(texts.join('')).toBe('你好！有什么可以帮你？');
  // 结束事件不带 taskId → 没有建任务
  const done = events.find((e) => e.kind === 'done')!.data as { status: string; taskId: string | null };
  expect(done).toMatchObject({ status: 'done', taskId: null });

  // 关键断言：**没有建 task**、**对话回合不占 running 配额**
  const [tasks] = await mysql.execute<RowDataPacket[]>('SELECT id FROM tasks WHERE conversation_id = ?', [id]);
  expect(tasks).toHaveLength(0);
  // 只断言这个用户自己的计数（别的用例可能在同一 Redis 里留了别的 user 的键）
  expect(Number(await redis.get(REDIS_KEYS.running(owner.id)) ?? 0)).toBe(0);
  // 对话回合不应该往任务队列里投任何消息（用前后差值判断，避免受别的用例残留影响）
  const before = (await queue.checkQueue(QUEUES.tasks)).messageCount;
  await waitTurnDone(body.turn.id);
  expect((await queue.checkQueue(QUEUES.tasks)).messageCount).toBe(before);

  // assistant 的 text 消息写进库（前端刷新后还能看到）
  const detail = await app.inject({ url: `/api/conversations/${id}`, cookies: cookies(owner) });
  const messages = detail.json<{ messages: Message[] }>().messages;
  const assistant = messages.find((m) => m.role === 'assistant');
  expect(assistant?.content).toEqual({ type: 'text', text: '你好！有什么可以帮你？' });
});

it('3.15.3 编辑取代：改最后一条消息会删掉原消息和回复，用新内容重新回复；不是最后一条就 409', async () => {
  setScript([
    { deltas: ['第一版回复'] },
    { deltas: ['第二版回复'] },
  ]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  const first = await submit(owner, id, { text: '弄好' });
  expect(first.statusCode).toBe(202);
  const firstBody = first.json<{ message: Message; turn: { id: string } }>();
  await waitTurnDone(firstBody.turn.id);
  // 回合结束后活动指针会清掉；等它清掉再改（还在生成时改会 409）
  for (let i = 0; i < 100; i += 1) {
    const d = await app.inject({ url: `/api/conversations/${id}`, cookies: cookies(owner) });
    if (d.json<{ activeTurnId: string | null }>().activeTurnId === null) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  const edited = await app.inject({
    method: 'POST', url: `/api/conversations/${id}/messages`, cookies: cookies(owner),
    payload: { text: '你好', replaceMessageId: String(firstBody.message.id) },
  });
  expect(edited.statusCode).toBe(202);
  const editedBody = edited.json<{ message: Message; turn: { id: string } }>();
  await waitTurnDone(editedBody.turn.id);

  const detail = await app.inject({ url: `/api/conversations/${id}`, cookies: cookies(owner) });
  const messages = detail.json<{ messages: Message[] }>().messages;
  const texts = messages.map((m) => `${m.role}:${m.content.type === 'text' ? m.content.text : m.content.type}`);
  expect(texts).toEqual(['user:你好', 'assistant:第二版回复']);

  // 旧消息 ID 已经不是最后一条（也不存在了）：再拿它改 → 409
  const stale = await app.inject({
    method: 'POST', url: `/api/conversations/${id}/messages`, cookies: cookies(owner),
    payload: { text: '再改', replaceMessageId: String(firstBody.message.id) },
  });
  expect(stale.statusCode).toBe(409);
  expect(stale.json<{ error: { code: string } }>().error.code).toBe('EDIT_NOT_LAST');
});

it('刷新续接：详情返回 activeTurnId，回合结束后自动清掉', async () => {
  // 假网关晚 1s 回包，保证「回合仍在跑」的窗口足够稳定地读到指针（不是靠运气抢跑）
  setScript([{ deltas: ['好的'], delayMs: 1000 }]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);

  const sent = await submit(owner, id, { text: '在吗' });
  expect(sent.statusCode).toBe(202);
  const turnId = sent.json<{ turn: { id: string } }>().turn.id;

  // 指针在 202 返回前就写好了（刷新后的前端靠它接上回合）
  expect(await redis.get(REDIS_KEYS.turnActive(id))).toBe(turnId);
  const active = await app.inject({ url: `/api/conversations/${id}`, cookies: cookies(owner) });
  expect(active.statusCode).toBe(200);
  expect(active.json()).toMatchObject({ activeTurnId: turnId, conversation: { id } });

  // 回合结束后 key 被 compare-and-delete 清掉，第二次加载不会再订阅旧回合
  await waitTurnDone(turnId);
  expect(await redis.get(REDIS_KEYS.turnActive(id))).toBeNull();
  const idle = await app.inject({ url: `/api/conversations/${id}`, cookies: cookies(owner) });
  expect(idle.json()).toMatchObject({ activeTurnId: null });
});

it('「帮我做一个咖啡馆网站」：模型调用 build → 建 task 并入队，done 事件带 taskId', async () => {
  setScript([
    {
      deltas: ['好的，我来做。'],
      build: { type: 'site', brief: '做一个咖啡馆介绍页，深色主题，含菜单和地图' },
      usage: { promptTokens: 40, completionTokens: 20 },
    },
  ]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);

  const sent = await submit(owner, id, { text: '帮我做一个咖啡馆网站' });
  expect(sent.statusCode).toBe(202);
  const turnId = sent.json<{ turn: { id: string } }>().turn.id;

  const events = await waitTurnDone(turnId);
  const done = events.find((e) => e.kind === 'done')!.data as { status: string; taskId: string | null };
  expect(done.status).toBe('done');
  expect(typeof done.taskId).toBe('string');
  expect(String(done.taskId)).toMatch(/^[0-7][0-9a-hjkmnp-tv-z]{25}$/);

  // task 真的建了，brief 作为 prompt，类型是 site
  const [tasks] = await mysql.execute<RowDataPacket[]>('SELECT type, status, prompt FROM tasks WHERE id = ?', [done.taskId]);
  expect(tasks[0]).toMatchObject({
    type: 'site',
    status: 'queued',
    prompt: '做一个咖啡馆介绍页，深色主题，含菜单和地图',
  });
  // 消息进了队列（worker 会拿去跑 agent + 验收）
  // 队列里可能还有别的用例残留，所以用「能找到这条」而不是「队首就是它」
  let delivered: unknown;
  for (let i = 0; i < 20 && delivered === undefined; i++) {
    const m = await queue.get(QUEUES.tasks, { noAck: true });
    if (!m) break;
    const body = JSON.parse(m.content.toString()) as { taskId?: string };
    if (body.taskId === done.taskId) delivered = body;
  }
  expect(delivered).toMatchObject({ v: 1, taskId: done.taskId, type: 'site', attempt: 1 });
});

it('需求模糊时先追问：不建 task，文字里带问句', async () => {
  setScript([
    { deltas: ['想做什么主题的网站？', '给谁看？', '有没有风格偏好？'], usage: { promptTokens: 15, completionTokens: 12 } },
  ]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);

  const sent = await submit(owner, id, { text: '帮我做个网站' }); // 没说做什么网站
  expect(sent.statusCode).toBe(202);
  const turnId = sent.json<{ turn: { id: string } }>().turn.id;

  const events = await waitTurnDone(turnId);
  const reply = events.filter((e) => e.kind === 'text').map((e) => (e.data as { delta: string }).delta).join('');
  expect(reply).toContain('？'); // 是问句，不是直接开工
  const done = events.find((e) => e.kind === 'done')!.data as { status: string; taskId: string | null };
  expect(done.taskId).toBeNull();

  const [tasks] = await mysql.execute<RowDataPacket[]>('SELECT id FROM tasks WHERE conversation_id = ?', [id]);
  expect(tasks).toHaveLength(0);
});

it('对话回合失败（网关 502）：回合标 failed、给一句人话，不建 task', async () => {
  setScript([{ status: 502 }]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);

  const sent = await submit(owner, id, { text: '你好' });
  const turnId = sent.json<{ turn: { id: string } }>().turn.id;

  const events = await waitTurnDone(turnId);
  const done = events.find((e) => e.kind === 'done')!.data as { status: string; error?: string; taskId: string | null };
  expect(done.status).toBe('failed');
  expect(done.taskId).toBeNull();
  expect(done.error).toContain('大模型'); // 人话，不是原始报错
  const [tasks] = await mysql.execute<RowDataPacket[]>('SELECT id FROM tasks WHERE conversation_id = ?', [id]);
  expect(tasks).toHaveLength(0);
});

it('对话回合带上历史（多轮上下文不丢）', async () => {
  setScript([
    { deltas: ['第一句的回答'], usage: { promptTokens: 10, completionTokens: 5 } },
    { deltas: ['第二句的回答'], usage: { promptTokens: 20, completionTokens: 6 } },
  ]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);

  const first = await submit(owner, id, { text: '第一句' });
  await waitTurnDone(first.json<{ turn: { id: string } }>().turn.id);
  const second = await submit(owner, id, { text: '第二句' });
  await waitTurnDone(second.json<{ turn: { id: string } }>().turn.id);

  // 第二次请求里应该能看到第一轮的问答
  const last = fakeLlm.requests.at(-1)!;
  const contents = last.messages.map((m) => chatMessageText(m.content));
  expect(contents).toContain('第一句');
  expect(contents).toContain('第一句的回答');
  expect(contents).toContain('第二句');
});

it('build 建的任务要挂到本轮用户消息上（review 意见 3）', async () => {
  setScript([{ build: { type: 'site', brief: '做一个咖啡馆页面' }, usage: { promptTokens: 30, completionTokens: 10 } }]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);

  const sent = await submit(owner, id, { text: '帮我做一个咖啡馆网站' });
  const turnId = sent.json<{ turn: { id: string }; message: Message }>().turn.id;
  const messageId = sent.json<{ message: Message }>().message.id;
  await waitTurnDone(turnId);

  // 关键：这条用户消息的 task_id 应该被 runner 更新成新任务（原来一直是 NULL → 孤儿）
  const detail = await app.inject({ url: `/api/conversations/${id}`, cookies: cookies(owner) });
  const messages = detail.json<{ messages: Message[] }>().messages;
  const mine = messages.find((m) => m.id === messageId);
  expect(mine?.taskId).toBeTruthy();
  expect(mine?.taskId).toMatch(/^[0-7][0-9a-hjkmnp-tv-z]{25}$/);
  // 会话详情里的 tasks 也包含它（前端能按 taskId 挂成果卡）
  const tasks = detail.json<{ tasks: Task[] }>().tasks;
  expect(tasks.some((t) => t.id === mine?.taskId)).toBe(true);
});

it('build 也受 running 配额约束：超额不建任务，回一句人话（review 意见 2）', async () => {
  setScript([{ build: { type: 'site', brief: '做一个页面' }, usage: { promptTokens: 20, completionTokens: 8 } }]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);

  // 先用直接路径占满 2 个槽位（maxRunningPerUser = 2）
  await submitTask(owner, id);
  await submitTask(owner, id);
  expect(await redis.get(REDIS_KEYS.running(owner.id))).toBe('2');

  const sent = await submit(owner, id, { text: '帮我做一个咖啡馆网站' });
  const turnId = sent.json<{ turn: { id: string } }>().turn.id;
  const events = await waitTurnDone(turnId);
  const done = events.find((e) => e.kind === 'done')!.data as { status: string; taskId: string | null };
  // 不建任务
  expect(done.taskId).toBeNull();
  // 回一句人话
  const reply = events.filter((e) => e.kind === 'text').map((e) => (e.data as { delta: string }).delta).join('');
  expect(reply).toContain('任务在做');
  // 会话里没有多出任务（只有前面那 2 个）
  const [tasks] = await mysql.execute<RowDataPacket[]>('SELECT id FROM tasks WHERE conversation_id = ?', [id]);
  expect(tasks).toHaveLength(2);
  // 配额没被多占
  expect(await redis.get(REDIS_KEYS.running(owner.id))).toBe('2');
});

it('build 不重复计「每分钟提交数」：一分钟内 4 次建站（前一个都已结束）都能建成', async () => {
  // 以前：每条消息计 1 次 + 每次 build 再计 1 次 → 第 4 次时 7 > 6，被误判超额，
  // 还回了「你已经有 2 个任务在做」这句不对的话。
  const build = { build: { type: 'site', brief: '做一个页面' }, usage: { promptTokens: 20, completionTokens: 8 } };
  setScript([build, build, build, build]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  for (let i = 0; i < 4; i += 1) {
    const sent = await submit(owner, id, { text: `帮我做第 ${i + 1} 个网站` });
    expect(sent.statusCode).toBe(202);
    const events = await waitTurnDone(sent.json<{ turn: { id: string } }>().turn.id);
    const done = events.find((e) => e.kind === 'done')!.data as { taskId: string | null };
    expect(done.taskId, `第 ${i + 1} 次应建成任务`).not.toBeNull();
    // 模拟 worker 跑完：释放并发槽位
    await mysql.execute("UPDATE tasks SET status = 'done', finished_at = UTC_TIMESTAMP(3) WHERE id = ?", [done.taskId]);
  }
});

it('token 计入当日总量（对话回合也花钱）', async () => {
  setScript([{ deltas: ['ok'], usage: { promptTokens: 100, completionTokens: 50 } }]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  const now = new Date();
  const date = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
  redisKeys.add(REDIS_KEYS.tokensDaily(date));
  await redis.del(REDIS_KEYS.tokensDaily(date));

  const sent = await submit(owner, id, { text: '你好' });
  await waitTurnDone(sent.json<{ turn: { id: string } }>().turn.id);
  expect(Number(await redis.get(REDIS_KEYS.tokensDaily(date)))).toBe(150);
});

it('带 taskType 仍走「直接建任务」（保留 #43 之前的同步语义）', async () => {
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  const sent = await submit(owner, id, { text: '做一个落地页', taskType: 'site' });
  expect(sent.statusCode).toBe(202);
  const body = sent.json<{ task: Task; message: Message }>();
  // 202 里直接带 task（不是 turn）
  expect(body.task).toMatchObject({ conversationId: id, status: 'queued', type: 'site', prompt: '做一个落地页' });
  expect(body).not.toHaveProperty('turn');
});

it('taskType 非法时 400（仍然校验）', async () => {
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  const bad = await app.inject({
    method: 'POST',
    url: `/api/conversations/${id}/messages`,
    cookies: cookies(owner),
    payload: { text: 'x', taskType: 'nope' },
  });
  expect(bad.statusCode).toBe(400);
});

it('SSE 能收到 thought 事件，且顺序在 text 之前（issue #51）', async () => {
  setScript([{ thought: '想一下怎么回答', deltas: ['你好', '！'], usage: { promptTokens: 9, completionTokens: 4 } }]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);

  const sent = await submit(owner, id, { text: '你好' });
  const turnId = sent.json<{ turn: { id: string } }>().turn.id;
  await waitTurnDone(turnId);

  const events = await app.inject({
    url: `/api/turns/${turnId}/events?conversationId=${id}`,
    cookies: cookies(owner),
  });
  expect(events.statusCode).toBe(200);
  const dataLines = events.body.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  const idxThought = dataLines.findIndex((e) => e.kind === 'thought');
  const idxText = dataLines.findIndex((e) => e.kind === 'text');
  expect(idxThought, 'SSE 应收到 thought 事件').toBeGreaterThanOrEqual(0);
  expect(idxThought).toBeLessThan(idxText); // 先思考再回答
  const thought = dataLines[idxThought];
  expect(thought.data).toMatchObject({ text: '想一下怎么回答' });
  expect(typeof thought.data.ms).toBe('number');
  expect(thought.data.live).toBeUndefined(); // 结束快照不带 live

  // 结束快照随回复存进消息的 thought 字段（刷新后还能看到 Thought 行），正文里没有推理
  const detail = await app.inject({ url: `/api/conversations/${id}`, cookies: cookies(owner) });
  const messages = detail.json<{ messages: Message[] }>().messages;
  const assistant = messages.find((m) => m.role === 'assistant');
  expect(assistant?.content).toMatchObject({ type: 'text', text: '你好！', thought: { text: '想一下怎么回答' } });
});

it('SSE：202 之后**立即**订阅也能拿到完整事件流（review 意见 1）', async () => {
  setScript([{ deltas: ['你', '好', '！'], usage: { promptTokens: 8, completionTokens: 3 } }]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);

  const sent = await submit(owner, id, { text: '你好' });
  expect(sent.statusCode).toBe(202);
  const turnId = sent.json<{ turn: { id: string } }>().turn.id;
  // 关键：**不等待**、立刻订阅。submit 已经在 202 前发了一条 status，
  // 所以这里不该 404；即使模型一个 token 都还没产出也要能连上。
  const events = await app.inject({
    url: `/api/turns/${turnId}/events?conversationId=${id}`,
    cookies: cookies(owner),
  });
  expect(events.statusCode).toBe(200);
  expect(events.headers['content-type']).toContain('text/event-stream');

  // 事件流里第一条是 status（submit 发的），之后的 text 完整
  const dataLines = events.body.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  expect(dataLines[0]).toMatchObject({ kind: 'status', data: { status: 'running' } });
  expect(dataLines.filter((e) => e.kind === 'text').map((e) => e.data.delta).join('')).toBe('你好！');
  expect(dataLines.some((e) => e.kind === 'done')).toBe(true);
  // seq 连续递增、不重复（submit 与 runner 用同一编号空间）
  const seqs = dataLines.map((e) => e.seq);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  expect(new Set(seqs).size).toBe(seqs.length);
});

it('SSE：/api/turns/:id/events 回放 text 与 done（带 conversationId 校验归属）', async () => {
  setScript([{ deltas: ['你', '好', '！'], usage: { promptTokens: 8, completionTokens: 3 } }]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);

  const sent = await submit(owner, id, { text: '你好' });
  const turnId = sent.json<{ turn: { id: string } }>().turn.id;
  await waitTurnDone(turnId); // 先让回合跑完，SSE 会走「回放历史」路径

  const events = await app.inject({
    url: `/api/turns/${turnId}/events?conversationId=${id}`,
    cookies: cookies(owner),
  });
  expect(events.statusCode).toBe(200);
  expect(events.headers['content-type']).toContain('text/event-stream');
  const body = events.body;
  // 事件形状：event: progress / id: <seq> / data: {json}
  expect(body).toContain('event: progress');
  const dataLines = body.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  const texts = dataLines.filter((e) => e.kind === 'text');
  expect(texts.map((e) => e.data.delta).join('')).toBe('你好！');
  expect(dataLines.some((e) => e.kind === 'done')).toBe(true);
});

it('SSE：归属校验——别人的会话 / 猜 turnId 都拿不到', async () => {
  setScript([{ deltas: ['secret-ish'], usage: { promptTokens: 5, completionTokens: 2 } }]);
  const owner = await seedUser();
  const outsider = await seedUser();
  const { id } = await createConversation(owner);
  const sent = await submit(owner, id, { text: '你好' });
  const turnId = sent.json<{ turn: { id: string } }>().turn.id;
  await waitTurnDone(turnId);

  // 1) 别的用户带正确 conversationId：404（会话不属于他）
  const foreign = await app.inject({
    url: `/api/turns/${turnId}/events?conversationId=${id}`,
    cookies: cookies(outsider),
  });
  expect(foreign.statusCode).toBe(404);

  // 2) 用户自己的另一个会话 id：404（turn 与该会话没有绑定）
  const other = await createConversation(owner);
  const wrongConversation = await app.inject({
    url: `/api/turns/${turnId}/events?conversationId=${other.id}`,
    cookies: cookies(owner),
  });
  expect(wrongConversation.statusCode).toBe(404);

  // 3) 不带 conversationId：404
  const noQuery = await app.inject({ url: `/api/turns/${turnId}/events`, cookies: cookies(owner) });
  expect(noQuery.statusCode).toBe(404);
});

// ---------- issue #67：每一种任务类型发出的消息都必须能被 shared 解析 ----------
//
// 背景：#44 加 docx/xlsx 时 worker 里有一份写死的类型清单没改，线上 xlsx 任务
// 被当毒消息 ack 掉、永远停在 queued（#63）。根因是两边各写一份格式、
// 而集成测试又绕过了队列。
//
// 这条用例把闭环钉住：经 **真 API** 建任务 → 从 queueForType 指定的**真队列**取消息
// → 用 **shared** 的 parseTaskMessage 解析。以后再加类型，只要漏改任何一边
// （api 的类型校验 / shared 的解析 / 队列路由），这里就会红。
describe('issue #67：每种 TASK_TYPES 的消息都能被 shared 解析', () => {
  it.each(TASK_TYPES)('%s 任务的消息可解析且 type/taskId 正确', async (type) => {
    const owner = await seedUser();
    const { id } = await createConversation(owner);
    const queueName = queueForType(type);

    // 队列平时由 worker 启动时声明；集成测试里没有 worker，所以按 shared 的
    // QUEUE_OPTIONS 自己声明一次（参数必须一致，否则和真 worker 冲突）。
    //
    // 注意：本文件另一条用例专门验证「render 队列不存在时 mandatory publish 返回 503」，
    // 所以这里用完必须在 finally 里把 render 删掉，否则会破坏它的前提。
    await queue.assertQueue(QUEUES.tasks, QUEUE_OPTIONS[QUEUES.tasks]);
    await queue.assertQueue(QUEUES.render, QUEUE_OPTIONS[QUEUES.render]);
    try {
      await queue.purgeQueue(QUEUES.render);
      await queue.purgeQueue(QUEUES.tasks);

      const response = await submit(owner, id, { text: `build a ${type}`, taskType: type });
      expect(response.statusCode).toBe(202);
      const task = response.json<{ task: Task }>().task;
      expect(task.type).toBe(type);

      const received = await queue.get(queueName, { noAck: true });
      if (!received) throw new Error(`${type} 任务没有出现在 ${queueName} 队列里`);

      // 关键断言：用 shared 的函数解析真实队列里的字节
      const parsed = parseTaskMessage(received.content);
      expect(parsed).not.toBeNull();
      expect(parsed).toMatchObject({ v: 1, taskId: task.id, type, attempt: 1 });

      // 路由也对（视频进 render，其余进 tasks）
      expect(received.fields.routingKey).toBe(queueName);

      // 每个类型打一行，PR 里直接贴
      console.log(`#67 ${type.padEnd(6)} → ${queueName.padEnd(13)} parsed=${JSON.stringify(parsed)}`);
    } finally {
      // 还原成「只有 tasks 队列」的状态，后面的用例（含 503 那条）才能按原前提跑
      await queue.deleteQueue(QUEUES.render).catch(() => undefined);
    }
  });
});

// ---------- issue #74：对话历史按预算裁剪 ----------

/** 与 seedHistory 用同一套文案，断言时直接复用。 */
const roundMessages = (i: number, userChars = 200, assistantChars = 300) => ({
  user: `第${i}轮：${'需求'.repeat(Math.ceil(userChars / 2))}`,
  assistant: `第${i}轮回复：${'答案'.repeat(Math.ceil(assistantChars / 2))}`,
});

/** 直接往库里插对话（user + assistant，可选每 N 轮一个 task_result），用于攒长会话。 */
async function seedHistory(conversationId: string, rounds: number, opts: { taskEvery?: number } = {}): Promise<void> {
  for (let i = 1; i <= rounds; i += 1) {
    const m = roundMessages(i);
    await mysql.execute(
      'INSERT INTO messages (conversation_id, task_id, role, content) VALUES (?, NULL, ?, ?)',
      [conversationId, 'user', JSON.stringify({ type: 'text', text: m.user })],
    );
    await mysql.execute(
      'INSERT INTO messages (conversation_id, task_id, role, content) VALUES (?, NULL, ?, ?)',
      [conversationId, 'assistant', JSON.stringify({ type: 'text', text: m.assistant })],
    );
    if (opts.taskEvery && i % opts.taskEvery === 0) {
      await mysql.execute(
        'INSERT INTO messages (conversation_id, task_id, role, content) VALUES (?, NULL, ?, ?)',
        [
          conversationId,
          'assistant',
          JSON.stringify({ type: 'task_result', taskId: `t${i}`, status: 'done', url: null, summary: `第${i}轮任务：做好了咖啡馆页面` }),
        ],
      );
    }
  }
}

it('issue #74：长会话的历史被裁到预算，较早轮次换成确定性摘要，最近一轮一定保留', async () => {
  setScript([{ deltas: ['好'], usage: { promptTokens: 10, completionTokens: 3 } }]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  // 50 轮 × 约 500 字 ≈ 远超 4000 估算 token 的预算（8000 × 0.5）
  await seedHistory(id, 50, { taskEvery: 10 });

  const sent = await submit(owner, id, { text: '继续' });
  expect(sent.statusCode).toBe(202);
  await waitTurnDone(sent.json<{ turn: { id: string } }>().turn.id);

  const req = fakeLlm.requests.at(-1)!;
  const contents = req.messages.map((m) => chatMessageText(m.content));

  // 1) 有一条确定性摘要，角色是 user
  const historyStart = req.messages.findIndex((m) => chatMessageText(m.content).startsWith('[历史摘要]'));
  expect(historyStart).toBeGreaterThanOrEqual(0);
  expect(req.messages[historyStart]!.role).toBe('user');
  expect(contents[historyStart]).toContain('较早的用户消息');
  expect(contents[historyStart]).toContain('较早的任务结果');

  // 2) 最早那一轮已经不在原文里（被摘要掉了）
  expect(contents.some((c) => c.startsWith('第1轮：'))).toBe(false);
  // 3) 最近一轮一定保留（原文进上下文）
  expect(contents).toContain(roundMessages(50).user);
  expect(contents).toContain(roundMessages(50).assistant);

  // 4) 估算 token 压到预算内（只算历史；system prompt 和本轮用户消息不在这份预算里）
  const { estimateMessagesTokens } = await import('./history-budget.js');
  const thisTurn = contents.lastIndexOf('继续');
  const historyOnly = req.messages.slice(historyStart, thisTurn);
  expect(estimateMessagesTokens(historyOnly)).toBeLessThanOrEqual(4_000);
});

it('issue #74：短会话原样保留，不产生摘要消息', async () => {
  setScript([{ deltas: ['好'], usage: { promptTokens: 10, completionTokens: 3 } }]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  await seedHistory(id, 2);

  const sent = await submit(owner, id, { text: '第三句' });
  await waitTurnDone(sent.json<{ turn: { id: string } }>().turn.id);

  const req = fakeLlm.requests.at(-1)!;
  const contents = req.messages.map((m) => chatMessageText(m.content));
  expect(contents.some((c) => c.startsWith('[历史摘要]'))).toBe(false);
  expect(contents).toContain(roundMessages(1).user);
  expect(contents).toContain(roundMessages(1).assistant);
  expect(contents).toContain(roundMessages(2).user);
});

it('issue #74：裁剪后历史不会以孤立的 assistant 开头（system 之后第一条是 user）', async () => {
  setScript([{ deltas: ['好'], usage: { promptTokens: 10, completionTokens: 3 } }]);
  const owner = await seedUser();
  const { id } = await createConversation(owner);
  await seedHistory(id, 30, { taskEvery: 5 });

  const sent = await submit(owner, id, { text: '继续' });
  await waitTurnDone(sent.json<{ turn: { id: string } }>().turn.id);

  const req = fakeLlm.requests.at(-1)!;
  expect(req.messages[0]!.role).toBe('system');
  expect(req.messages[1]!.role).toBe('user');
});

it('重命名会话：本人可改、空标题拒绝、别人的会话 404', async () => {
  const owner = await seedUser();
  const outsider = await seedUser();
  const { id } = await createConversation(owner);

  const renamed = await app.inject({
    method: 'PATCH', url: `/api/conversations/${id}`, cookies: cookies(owner), payload: { title: '新名字' },
  });
  expect(renamed.statusCode).toBe(200);
  expect(renamed.json<{ conversation: Conversation }>().conversation.title).toBe('新名字');

  const empty = await app.inject({
    method: 'PATCH', url: `/api/conversations/${id}`, cookies: cookies(owner), payload: { title: '   ' },
  });
  expect(empty.statusCode).toBe(400);

  const other = await app.inject({
    method: 'PATCH', url: `/api/conversations/${id}`, cookies: cookies(outsider), payload: { title: '偷改' },
  });
  expect(other.statusCode).toBe(404);
});
