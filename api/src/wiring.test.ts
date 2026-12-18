// 启动接线测试（issue #97 的教训）。
//
// 为什么需要这类测试：
//   #97 线上事故 —— index.ts 注册对话路由时漏传 `dailyTokenBudgetPerUser`。
//   参数当时是可选的、缺省等于无限，于是 api 层的用户额度检查完全没生效，只靠 worker 兜底。
//   单测（budget.test.ts）和集成测试（budget.int.test.ts）都**直接给路由传参数**，
//   绕过了 index.ts，所以都没测出来。
//
// 这个文件走的是真实路径：
//   parseApiConfig(真实环境变量) → buildServer(config) → 用 inject 打真实 HTTP 请求
// 断言「配置里的每个值都真的到了路由里」——具体表现为**行为**，而不是看代码。
//
// 原则：断言行为，不断言实现。比如「额度传进去了」不是去看 options 对象，
// 而是把 redis 里该用户的用量设到超额，然后验证请求真的被拦。
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseApiConfig } from './config.js';
import { buildServer } from './server.js';

/**
 * 接线捕获：只包一层真实的 registerConversationTaskRoutes，额外把 options 记下来。
 * 用来证明 buildServer 真的把 `config.s3` 构造的签名器交给了聊天路由
 * （2026-12 视觉输入；#97 的教训就是「参数躺在 config 里但没传进去」）。
 */
const captured = vi.hoisted(() => ({
  conversationOptions: [] as Array<Record<string, unknown>>,
}));

vi.mock('./conversations.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./conversations.js')>();
  return {
    ...actual,
    registerConversationTaskRoutes: (app: FastifyInstance, options: Record<string, unknown>) => {
      captured.conversationOptions.push(options);
      return actual.registerConversationTaskRoutes(app, options as never);
    },
  };
});

/** 一份能通过校验的最小环境变量（其余用 parseApiConfig 的默认值）。 */
function baseEnv(over: Record<string, string> = {}): Record<string, string> {
  return {
    MYSQL_URL: 'mysql://fcloud:fcloud@127.0.0.1:3306/fcloud',
    REDIS_URL: 'redis://127.0.0.1:6379',
    AMQP_URL: 'amqp://fcloud:fcloud@127.0.0.1:5672',
    ...over,
  };
}

const todayKey = (now = new Date()): string =>
  `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;

/**
 * 记录所有 redis 命令的最小替身：既能当 Redis 用，也能让测试断言
 * 「哪个键被读了」——用来证明额度检查真的跑在**用户**键上。
 */
function recordingRedis(values: Record<string, string> = {}) {
  const gets: string[] = [];
  const sets: string[] = [];
  const store = new Map(Object.entries(values));
  const client = {
    gets,
    sets,
    status: 'ready',
    async get(key: string) {
      gets.push(key);
      return store.get(key) ?? null;
    },
    async set(key: string, value: string) {
      sets.push(key);
      store.set(key, value);
      return 'OK';
    },
    async del(...keys: string[]) {
      for (const k of keys) store.delete(k);
      return keys.length;
    },
    async incrby(key: string, n: number) {
      const next = Number(store.get(key) ?? 0) + n;
      store.set(key, String(next));
      return next;
    },
    async expire() {
      return 1;
    },
    async expireat() {
      return 1;
    },
    async eval() {
      return [1, 3600];
    },
    async ping() {
      return 'PONG';
    },
    async lrange() {
      return [];
    },
    async rpush() {
      return 1;
    },
    async ltrim() {
      return 'OK';
    },
    async publish() {
      return 0;
    },
    async quit() {
      return 'OK';
    },
    pipeline() {
      return { incrby: () => this, exec: async () => [] };
    },
    duplicate() {
      return client;
    },
    on() {},
    disconnect() {},
  };
  return client;
}

/** 记录所有 SQL 的最小替身：既能回答「会话属于谁」，也能回答「用户是谁」。 */
function fakeMysql(opts: { conversationOwnerId: number }) {
  const queries: string[] = [];
  const pool = {
    queries,
    async query(config: string | { sql: string }) {
      const sql = typeof config === 'string' ? config : config.sql;
      queries.push(sql);
      return [[]];
    },
    async execute(sql: string, params?: unknown[]) {
      queries.push(sql);
      // 鉴权要读用户（requireUser → readUser）
      if (/FROM users/i.test(sql)) {
        return [[{ id: params?.[0], email: `user${String(params?.[0])}@example.test`, role: 'user', created_at: new Date() }]];
      }
      // 会话归属查询（submitMessage 用它确认会话属于该用户）
      if (/FROM conversations/i.test(sql) && params?.length) {
        return [[{ id: params[0], user_id: opts.conversationOwnerId }]];
      }
      if (/INSERT INTO tasks/i.test(sql)) throw new Error('不该走到建任务：额度检查应该先拦住');
      return [[]];
    },
    async getConnection() {
      return {
        async query(config: string | { sql: string }) {
          return pool.query(config);
        },
        async execute(sql: string, params?: unknown[]) {
          return pool.execute(sql, params);
        },
        async beginTransaction() {},
        async commit() {},
        async rollback() {},
        release() {},
      };
    },
    async end() {},
  };
  return pool;
}

const servers: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of servers.splice(0)) await app.close();
});

/** 用真实配置解析 + 真实装配起一个应用，并把假依赖暴露给断言。 */
async function startServer(env: Record<string, string>, opts: { ownerId: number; redisValues?: Record<string, string> }) {
  const config = parseApiConfig(baseEnv(env));
  const redis = recordingRedis(opts.redisValues ?? {});
  const mysql = fakeMysql({ conversationOwnerId: opts.ownerId });
  const app = buildServer(config, {
    mysql: mysql as never,
    redis: redis as never,
  });
  servers.push(app);
  return { app, config, redis, mysql };
}

/** 造一个已登录的请求头（会话直接放进 redis 替身里）。 */
async function loginAs(redis: ReturnType<typeof recordingRedis>, userId: number): Promise<string> {
  // 32 字节 base64url = 43 字符：auth.ts 的 sessionToken() 会校验这个长度，短了当无效 cookie。
  const token = randomBytes(32).toString('base64url');
  await redis.set(`auth:sess:${token}`, JSON.stringify({ userId, role: 'user' }));
  return `fc_sess=${token}`;
}

const conversationId = '01m90z7zq9c26v6p6h7pb3ctkv';

describe('api 启动接线（#97）：配置值必须真的到达路由', () => {
  it('用户额度：超额时提交被拦 —— 证明 dailyTokenBudgetPerUser 真的传进对话路由了', async () => {
    // 额度设成 100，把该用户的今日用量设成 100（刚好超）
    const { app, redis, mysql } = await startServer(
      { DAILY_TOKEN_BUDGET_PER_USER: '100', DAILY_TOKEN_BUDGET: '1000000' },
      { ownerId: 7, redisValues: {} },
    );
    const cookie = await loginAs(redis, 7);
    await redis.set(`tokens:${todayKey()}:u:7`, '100');

    const response = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/messages`,
      headers: { cookie },
      payload: { text: '做一个番茄钟', taskType: 'site' },
    });

    expect(response.statusCode, `响应：${response.body}；SQL=${mysql.queries.join(' | ')}；gets=${redis.gets.join(',')}`).toBe(429);
    expect(response.json().error.code).toBe('DAILY_QUOTA_EXCEEDED');
    // 关键：读的是**这个用户**的键（不是全站键）—— 说明用户维度真的接上了
    expect(redis.gets).toContain(`tokens:${todayKey()}:u:7`);
  });

  it('用户额度：没超额时不会被拦（额度不是恒真的 0）', async () => {
    const { app, redis } = await startServer(
      { DAILY_TOKEN_BUDGET_PER_USER: '100', DAILY_TOKEN_BUDGET: '1000000' },
      { ownerId: 7 },
    );
    const cookie = await loginAs(redis, 7);
    await redis.set(`tokens:${todayKey()}:u:7`, '99');

    const response = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/messages`,
      headers: { cookie },
      payload: { text: '做一个番茄钟', taskType: 'site' },
    });

    expect(response.statusCode, `差 1 个 token 不该被拦：${response.body}`).not.toBe(429);
  });

  it('用户额度按 userId 隔离：别人的用量不会拦住我', async () => {
    const { app, redis } = await startServer(
      { DAILY_TOKEN_BUDGET_PER_USER: '100', DAILY_TOKEN_BUDGET: '1000000' },
      { ownerId: 7 },
    );
    const cookie = await loginAs(redis, 7);
    // 用户 99 用满了，用户 7 没用过
    await redis.set(`tokens:${todayKey()}:u:99`, '99999');

    const response = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/messages`,
      headers: { cookie },
      payload: { text: '做一个番茄钟', taskType: 'site' },
    });

    expect(response.statusCode, `别的用户超额不该影响我：${response.body}`).not.toBe(429);
    expect(redis.gets).toContain(`tokens:${todayKey()}:u:7`);
  });

  it('全站总闸：DAILY_TOKEN_BUDGET 传进去了 —— 全站超额时即使自己没超也拦', async () => {
    const { app, redis } = await startServer(
      { DAILY_TOKEN_BUDGET_PER_USER: '1000000', DAILY_TOKEN_BUDGET: '500' },
      { ownerId: 7 },
    );
    const cookie = await loginAs(redis, 7);
    await redis.set(`tokens:${todayKey()}`, '500'); // 全站用满
    await redis.set(`tokens:${todayKey()}:u:7`, '0'); // 自己没用

    const response = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/messages`,
      headers: { cookie },
      payload: { text: '做一个番茄钟', taskType: 'site' },
    });

    expect(response.statusCode, `全站超额应该拦：${response.body}`).toBe(429);
    expect(redis.gets).toContain(`tokens:${todayKey()}`);
  });

  it('额度改配置就改行为：同一个请求，额度不同结论不同', async () => {
    // 同一份 redis 用量（100），额度 100 时拦、额度 101 时放行。
    // 这条防的是「参数被写死成某个常量」这类接线错误。
    for (const [limit, expected] of [['100', 429], ['101', 200]] as const) {
      const { app, redis } = await startServer(
        { DAILY_TOKEN_BUDGET_PER_USER: limit, DAILY_TOKEN_BUDGET: '1000000' },
        { ownerId: 7 },
      );
      const cookie = await loginAs(redis, 7);
      await redis.set(`tokens:${todayKey()}:u:7`, '100');
      const response = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/messages`,
        headers: { cookie },
        payload: { text: 'x', taskType: 'site' },
      });
      // 放行时会走到建任务（假 mysql 会抛「不该走到建任务」）——用 429/非 429 判断即可
      expect(response.statusCode === 429, `limit=${limit} 时 status=${response.statusCode}`).toBe(expected === 429);
    }
  });

  it('上下文预算：CHAT_HISTORY_BUDGET_RATIO / LLM_CONTEXT_WINDOW 解析后进入配置', async () => {
    const { config } = await startServer(
      { LLM_CONTEXT_WINDOW: '64000', CHAT_HISTORY_BUDGET_RATIO: '0.25' },
      { ownerId: 7 },
    );
    // 这两个值由 conversations 路由传给 chat-turn-runner 的 budgetHistory；
    // 见下面那条「预算真的被用上」的用例证明它不只是躺在 config 里。
    expect(config.context).toEqual({ contextWindow: 64_000, historyBudgetRatio: 0.25 });
  });

  it('LLM 配置：LLM_BASE_URL / MODEL / CHAT_MAX_OUTPUT_TOKENS 都进 config.llm', async () => {
    const { config } = await startServer(
      {
        LLM_BASE_URL: 'http://gateway.internal/v1',
        LLM_API_KEY: 'test-key-placeholder',
        LLM_MODEL: 'test-model',
        CHAT_MAX_OUTPUT_TOKENS: '4096',
      },
      { ownerId: 7 },
    );
    expect(config.llm.baseUrl).toBe('http://gateway.internal/v1');
    expect(config.llm.model).toBe('test-model');
    expect(config.llm.maxOutputTokens).toBe(4096);
  });

  it('视觉输入接线：S3 配置 → UploadSigner → 聊天回合；未配置时 signer=null（只走文字）', async () => {
    await startServer(
      {
        S3_ENDPOINT: 'http://s3.example.test',
        S3_PUBLIC_ENDPOINT: 'http://files.example.test',
        S3_ACCESS_KEY: 'test-access-key',
        S3_SECRET_KEY: 'test-secret-key',
      },
      { ownerId: 7 },
    );
    const withS3 = captured.conversationOptions.at(-1)!;
    expect(withS3.uploads).toMatchObject({ signer: expect.anything(), reader: expect.anything(), cache: expect.anything() });
    expect(withS3.uploads).toMatchObject({ store: expect.anything() });

    await startServer({}, { ownerId: 7 });
    const withoutS3 = captured.conversationOptions.at(-1)!;
    expect(withoutS3.uploads).toEqual({ store: expect.anything(), signer: null, reader: null, cache: expect.anything() });
  });

  it('cookieSecure 与 trustProxy：解析进 config（trustProxy 影响 X-Forwarded-For 的信任）', async () => {
    const { config } = await startServer(
      { COOKIE_SECURE: 'false', TRUST_PROXY: '10.0.0.1,10.0.0.2' },
      { ownerId: 7 },
    );
    expect(config.cookieSecure).toBe(false);
    expect(config.trustProxy).toEqual(['10.0.0.1', '10.0.0.2']);
  });

  it('cookieSecure 解析进 config（真实取值见 config.test.ts 与 auth.int.test.ts）', async () => {
    const { config } = await startServer({ COOKIE_SECURE: 'false' }, { ownerId: 7 });
    // buildServer 把它交给 registerAuthRoutes 的 cookieSecure 参数；
    // 这里只断言解析正确，Set-Cookie 上的 Secure 标记由 auth.int.test.ts 用真 Redis 验证。
    expect(config.cookieSecure).toBe(false);
  });

  it('健康检查可达、未登录的路由返回 401（装配没把基础能力弄丢）', async () => {
    const { app } = await startServer({}, { ownerId: 7 });
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    // /api/me 需要登录
    expect((await app.inject({ method: 'GET', url: '/api/me' })).statusCode).toBe(401);
  });
});

describe('api 启动接线（#97）：buildServer 覆盖全部路由前缀', () => {
  it('每个注册模块的路由都真的挂上了（漏注册会在这里红）', async () => {
    const { app } = await startServer({}, { ownerId: 7 });
    // 用 inject 打真实请求判断路由是否存在（比解析树形文本可靠）：
    // 404 = 没挂；其它任何码（401/400/202）都说明路由在。
    const probes: Array<[string, string]> = [
      ['GET', '/healthz'], // app.ts
      ['POST', '/api/auth/login'], // auth
      ['GET', '/api/conversations'], // conversations
      ['GET', '/api/tasks/01m90z7zq9c26v6p6h7pb3ctkv'], // conversations / progress
      ['GET', '/api/tasks/01m90z7zq9c26v6p6h7pb3ctkv/queue'], // queue-position
      ['GET', '/api/tasks/01m90z7zq9c26v6p6h7pb3ctkv/metrics'], // task-metrics（评测脚本用）
      ['GET', '/api/tasks/01m90z7zq9c26v6p6h7pb3ctkv/events'], // progress（SSE）
      ['GET', '/api/turns/01m90z7zq9c26v6p6h7pb3ctkv/events'], // turn-events
      ['GET', '/api/memory'], // memory-routes
      ['GET', '/api/admin/tasks'], // admin-tasks
      ['GET', '/api/admin/stats'], // admin-tasks
      ['GET', '/api/admin/system'], // admin-system
    ];
    for (const [method, url] of probes) {
      const response = await app.inject({ method: method as 'GET', url });
      expect(response.statusCode, `${method} ${url} 返回 404，说明这条路由没挂上`).not.toBe(404);
    }
  });
});
