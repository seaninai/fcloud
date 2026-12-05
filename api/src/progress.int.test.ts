import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { LIMITS, REDIS_KEYS } from '@fcloud/shared';
import type { ProgressEvent, TaskStatus } from '@fcloud/shared';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import type { Pool, ResultSetHeader } from 'mysql2/promise';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { registerAuthRoutes } from './auth.js';
import { loadLocalEnvironment, parseMysqlConfig, parseRedisConfig } from './config.js';
import { createMysqlPool } from './mysql.js';
import { registerProgressRoutes } from './progress.js';

const run = promisify(execFile);
const userIds = new Set<number>();
const conversationIds = new Set<string>();
const taskIds = new Set<string>();
const sessionKeys = new Set<string>();
const apps: FastifyInstance[] = [];
let mysql: Pool;
let redis: Redis;
let origin: string;

async function serve() {
  const app = buildApp({ mysql: async () => {}, redis: async () => {}, rabbitmq: async () => {} });
  registerAuthRoutes(app, { mysql, redis, cookieSecure: false });
  registerProgressRoutes(app, { mysql, redis });
  apps.push(app);
  return { app, origin: await app.listen({ host: '127.0.0.1', port: 0 }) };
}

async function user(): Promise<{ id: number; cookie: string }> {
  const [result] = await mysql.execute<ResultSetHeader>(
    'INSERT INTO users (email, password_hash) VALUES (?, ?)',
    [`progress-${randomBytes(8).toString('hex')}@example.test`, 'unused-test-hash'],
  );
  const id = result.insertId;
  userIds.add(id);
  const token = randomBytes(32).toString('base64url');
  const key = REDIS_KEYS.authSession(token);
  sessionKeys.add(key);
  await redis.set(key, JSON.stringify({ userId: id, role: 'user' }), 'EX', 60);
  return { id, cookie: `fc_sess=${token}` };
}

async function task(owner: number, status: TaskStatus = 'running'): Promise<string> {
  const conversationId = ulid().toLowerCase();
  const id = ulid().toLowerCase();
  conversationIds.add(conversationId);
  taskIds.add(id);
  await mysql.execute('INSERT INTO conversations (id, user_id) VALUES (?, ?)', [conversationId, owner]);
  await mysql.execute(
    "INSERT INTO tasks (id, conversation_id, user_id, type, status, prompt) VALUES (?, ?, ?, 'site', ?, '')",
    [id, conversationId, owner, status],
  );
  return id;
}

function progress(taskId: string, seq: number): ProgressEvent {
  return { v: 1, taskId, seq, ts: new Date().toISOString(), kind: 'log', data: { text: `step ${seq}\nline 2` } };
}

async function publish(event: ProgressEvent): Promise<void> {
  const record = JSON.stringify(event);
  await redis.multi().rpush(REDIS_KEYS.progressLog(event.taskId), record)
    .publish(REDIS_KEYS.progressChannel(event.taskId), record).exec();
}

async function subscribers(taskId: string): Promise<number> {
  const [, count] = await redis.pubsub('NUMSUB', REDIS_KEYS.progressChannel(taskId)) as [string, number];
  return Number(count);
}

function connect(taskId: string, cookie?: string, lastId?: string, address = origin, timeout = 4000) {
  const headers = new Headers();
  if (cookie) headers.set('cookie', cookie);
  if (lastId) headers.set('last-event-id', lastId);
  return fetch(`${address}/api/tasks/${taskId}/events`, { headers, signal: AbortSignal.timeout(timeout) });
}

function stream(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  async function nextFrame(): Promise<string | undefined> {
    let end = buffer.indexOf('\n\n');
    while (end === -1) {
      const { done, value } = await reader.read();
      if (done) {
        expect(buffer).toBe('');
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      end = buffer.indexOf('\n\n');
    }
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    return frame;
  }

  return { nextFrame, cancel: () => reader.cancel() };
}

function wire(event: ProgressEvent): string {
  return `event: progress\nid: ${event.seq}\ndata: ${JSON.stringify(event)}`;
}

beforeAll(async () => {
  loadLocalEnvironment();
  mysql = createMysqlPool(parseMysqlConfig(process.env).mysqlUrl);
  redis = new Redis(parseRedisConfig(process.env).redisUrl, { lazyConnect: true, retryStrategy: () => null });
  redis.on('error', () => {});
  await redis.connect();
  ({ origin } = await serve());
});

afterAll(async () => {
  try {
    await Promise.all(apps.map((app) => {
      const closing = app.close();
      app.server.closeAllConnections();
      return closing;
    }));
    for (const id of taskIds) {
      await mysql.execute('DELETE FROM tasks WHERE id = ?', [id]);
      await redis.del(REDIS_KEYS.progressLog(id));
    }
    for (const id of conversationIds) await mysql.execute('DELETE FROM conversations WHERE id = ?', [id]);
    for (const id of userIds) await mysql.execute('DELETE FROM users WHERE id = ?', [id]);
    if (sessionKeys.size) await redis.del(...sessionKeys);
  } finally {
    redis?.disconnect();
    await mysql?.end();
  }
});

describe('task progress over HTTP with MySQL and Redis', () => {
  it('authenticates and checks ownership before subscribing', async () => {
    const owner = await user();
    const outsider = await user();
    const id = await task(owner.id);
    const anonymous = await connect(id);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
    const forbidden = await connect(id, outsider.cookie);
    const missing = await connect(ulid().toLowerCase(), owner.cookie);
    expect(forbidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await forbidden.json()).toEqual(await missing.json());
    expect(await subscribers(id)).toBe(0);
  });

  it('replays, resumes without duplicates across the replay/live handoff, and ends after live done', async () => {
    const owner = await user();
    const id = await task(owner.id);
    const first = progress(id, 1);
    await publish(first);
    const original = stream(await connect(id, owner.cookie));
    expect(await original.nextFrame()).toBe(wire(first));
    expect(await subscribers(id)).toBe(1);
    await original.cancel();
    await vi.waitFor(async () => expect(await subscribers(id)).toBe(0));

    const second = progress(id, 2);
    const third = progress(id, 3);
    const fourth = progress(id, 4);
    await publish(second);
    const lrange = redis.lrange.bind(redis);
    const historyRead = vi.spyOn(redis, 'lrange').mockImplementationOnce(async (key, start, stop) => {
      expect(await subscribers(id)).toBe(1);
      await publish(third);
      const history = await lrange(key, start, stop);
      await publish(fourth);
      return history;
    });
    try {
      const resumed = stream(await connect(id, owner.cookie, '1'));
      for (const event of [second, third, fourth]) expect(await resumed.nextFrame()).toBe(wire(event));
      const done: ProgressEvent = { ...progress(id, 5), kind: 'done', data: { status: 'done', url: null } };
      await publish(done);
      expect(await resumed.nextFrame()).toBe(wire(done));
      expect(await resumed.nextFrame()).toBeUndefined();
      await vi.waitFor(async () => expect(await subscribers(id)).toBe(0));
    } finally {
      historyRead.mockRestore();
    }
  });

  it('closes after replay for terminal tasks with or without a remaining done event', async () => {
    const owner = await user();
    const id = await task(owner.id, 'canceled');
    const event = progress(id, 1);
    await publish(event);
    const replay = stream(await connect(id, owner.cookie, 'invalid'));
    expect(await replay.nextFrame()).toBe(wire(event));
    expect(await replay.nextFrame()).toBeUndefined();

    const done: ProgressEvent = { ...progress(id, 2), kind: 'done', data: { status: 'canceled', url: null } };
    await publish(done);
    const afterDone = stream(await connect(id, owner.cookie, '2'));
    expect(await afterDone.nextFrame()).toBeUndefined();
  });

  it('catches up and closes when a queued task is canceled during replay setup without a done event', async () => {
    const owner = await user();
    const id = await task(owner.id, 'queued');
    const first = progress(id, 1);
    const second = progress(id, 2);
    await publish(first);
    const lrange = redis.lrange.bind(redis);
    const readHistory = vi.spyOn(redis, 'lrange').mockImplementationOnce(async (key, start, stop) => {
      expect(await subscribers(id)).toBe(1);
      const history = await lrange(key, start, stop);
      await redis.rpush(key, JSON.stringify(second));
      await mysql.execute("UPDATE tasks SET status = 'canceled' WHERE id = ?", [id]);
      return history;
    });
    try {
      const replay = stream(await connect(id, owner.cookie));
      expect(await replay.nextFrame()).toBe(wire(first));
      expect(await replay.nextFrame()).toBe(wire(second));
      expect(await replay.nextFrame()).toBeUndefined();
      await vi.waitFor(async () => expect(await subscribers(id)).toBe(0));
    } finally {
      readHistory.mockRestore();
    }
  });

  it('returns a sanitized JSON error and releases the subscription when replay setup fails', async () => {
    const owner = await user();
    const id = await task(owner.id);
    const readHistory = vi.spyOn(redis, 'lrange').mockRejectedValueOnce(new Error('internal Redis details'));
    try {
      const failed = await connect(id, owner.cookie);
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ error: { code: 'SERVICE_UNAVAILABLE', message: '进度服务暂不可用' } });
      await vi.waitFor(async () => expect(await subscribers(id)).toBe(0));
    } finally {
      readHistory.mockRestore();
    }
  });

  it('checks status at the 20-second heartbeat, isolates subscriptions, and closes streams on shutdown', async () => {
    const owner = await user();
    const id = await task(owner.id);
    const queuedId = await task(owner.id, 'queued');
    const server = await serve();
    const started = Date.now();
    const first = stream(await connect(id, owner.cookie, undefined, server.origin, 27_000));
    const second = stream(await connect(id, owner.cookie, undefined, server.origin, 27_000));
    const queued = stream(await connect(queuedId, owner.cookie, undefined, server.origin, 27_000));
    expect(await subscribers(id)).toBe(2);
    expect(await subscribers(queuedId)).toBe(1);
    await second.cancel();
    await vi.waitFor(async () => expect(await subscribers(id)).toBe(1));

    const last = progress(queuedId, 1);
    await redis.rpush(REDIS_KEYS.progressLog(queuedId), JSON.stringify(last));
    await mysql.execute("UPDATE tasks SET status = 'failed' WHERE id = ?", [queuedId]);
    expect(await first.nextFrame()).toBe(': ping');
    expect(Date.now() - started).toBeGreaterThanOrEqual(19_500);
    expect(await queued.nextFrame()).toBe(wire(last));
    expect(await queued.nextFrame()).toBeUndefined();
    await vi.waitFor(async () => expect(await subscribers(queuedId)).toBe(0));

    await server.app.close();
    expect(await first.nextFrame()).toBeUndefined();
    await vi.waitFor(async () => expect(await subscribers(id)).toBe(0));
  }, 30_000);

  it('publishes the fake CLI events live and retains the same JSON in a bounded expiring log', async () => {
    const owner = await user();
    const id = await task(owner.id);
    const log = REDIS_KEYS.progressLog(id);
    const events = Array.from({ length: LIMITS.progressLogMax }, (_, index) => JSON.stringify(progress(id, index + 1)));
    await redis.rpush(log, ...events);
    const live = stream(await connect(id, owner.cookie, String(LIMITS.progressLogMax), origin, 8000));
    await run(process.execPath, ['--import', 'tsx', 'src/fake-progress.ts', id], { timeout: 5000 });
    const history = await redis.lrange(log, 0, -1);
    expect(history).toHaveLength(LIMITS.progressLogMax);
    expect(JSON.parse(history[0]!).seq).toBe(6);
    expect(await redis.ttl(log)).toBeGreaterThan(LIMITS.progressLogTtlSeconds - 5);
    const simulated = history.slice(-5).map((record) => JSON.parse(record) as ProgressEvent);
    expect(simulated.map((event) => event.seq)).toEqual([501, 502, 503, 504, 505]);
    expect(simulated.map((event) => event.kind)).toEqual(['status', 'step', 'log', 'status', 'done']);
    for (const event of simulated) expect(await live.nextFrame()).toBe(wire(event));
    expect(await live.nextFrame()).toBeUndefined();
    await expect(run(process.execPath, ['--import', 'tsx', 'src/fake-progress.ts', `${id}\n`])).rejects.toMatchObject({ code: 1 });
  }, 10_000);
});
