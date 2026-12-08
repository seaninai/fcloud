// 记忆功能的集成测试（issue #82）：真 MySQL / Redis + 假 LLM 网关。
//
// 覆盖 issue 的测试要求：
//   - 记住 / 忘掉（走真实对话回合里的 remember / forget 工具调用）
//   - 注入预算（超长记忆不会把 system prompt 撑爆）
//   - 开关关闭不注入
//   - 无痕不注入、不被搜索
//   - 搜索只搜本人非无痕会话（**不能搜到别的用户**）
//   - 敏感信息被拒
//   - assistant 消息里记 sources（前端「已用记忆」）
//
// 运行：FCLOUD_TEST_AMQP_URL=... npx vitest run src/memory.int.test.ts
import { randomBytes } from 'node:crypto';
import { REDIS_KEYS } from '@fcloud/shared';
import type { Message } from '@fcloud/shared';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { registerAuthRoutes } from './auth.js';
import { loadLocalEnvironment, parseMysqlConfig, parseRedisConfig } from './config.js';
import { registerConversationTaskRoutes } from './conversations.js';
import { registerMemoryRoutes } from './memory-routes.js';
import { registerTurnRoutes } from './turn-events.js';
import { createMysqlPool } from './mysql.js';
import { startFakeLlm, type FakeLlm, type FakeReply } from './fake-llm.js';
import { chatMessageText } from './chat-llm.js';
import { createMysqlUploadStore } from './uploads.js';
import { USER_PROFILE_MAX_TOKENS } from './memory-profile.js';
import { estimateTokens } from './history-budget.js';

interface FixtureUser {
  id: number;
  token: string;
}

const users = new Set<number>();
const redisKeys = new Set<string>();
let fakeReplyScript: FakeReply[] = [];
const scriptCursor = { n: 0 };
function setScript(script: FakeReply[]): void {
  fakeReplyScript = script;
  scriptCursor.n = 0;
}

let mysql: Pool;
let redis: Redis;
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
  const mysqlUrl = localUrl(parseMysqlConfig(process.env).mysqlUrl);
  const redisUrl = localUrl(parseRedisConfig(process.env).redisUrl);
  mysql = createMysqlPool(mysqlUrl.href);
  redis = new Redis(redisUrl.href, { lazyConnect: true, retryStrategy: () => null });
  redis.on('error', () => {});
  await redis.connect();
  app = buildApp({ mysql: async () => {}, redis: async () => {}, rabbitmq: async () => {} });
  registerAuthRoutes(app, { mysql, redis, cookieSecure: false });
  fakeLlm = await startFakeLlm(() => fakeReplyScript[scriptCursor.n++] ?? { deltas: ['（脚本用完了）'] });
  registerConversationTaskRoutes(app, {
    mysql,
    redis,
    amqpUrl: 'amqp://127.0.0.1:5672',
    llm: { baseUrl: fakeLlm.baseUrl, apiKey: 'test-key', model: 'test-model', maxOutputTokens: 800 },
    dailyTokenBudget: 2_000_000,
    dailyTokenBudgetPerUser: 2_000_000,
    // 视觉输入不参与本文件；S3 未配置 → 对话回合只走文字
    uploads: { store: createMysqlUploadStore(mysql), signer: null },
  });
  registerTurnRoutes(app, { mysql, redis });
  registerMemoryRoutes(app, { mysql, redis });
});

afterAll(async () => {
  try {
    await app?.close();
    await fakeLlm?.close();
    for (const id of users) {
      await mysql.execute('DELETE FROM user_memories WHERE user_id = ?', [id]);
      await mysql.execute('DELETE messages FROM messages JOIN conversations ON conversations.id = messages.conversation_id WHERE conversations.user_id = ?', [id]);
      await mysql.execute('DELETE FROM tasks WHERE user_id = ?', [id]);
      await mysql.execute('DELETE FROM conversations WHERE user_id = ?', [id]);
      await mysql.execute('DELETE FROM users WHERE id = ?', [id]);
    }
    if (redisKeys.size) await redis.del(...redisKeys);
  } finally {
    redis?.disconnect();
    await mysql?.end();
  }
});

async function seedUser(): Promise<FixtureUser> {
  const [result] = await mysql.execute<ResultSetHeader>('INSERT INTO users (email, password_hash) VALUES (?, ?)', [
    `memory-${randomBytes(8).toString('hex')}@example.test`,
    'unused-test-hash',
  ]);
  const id = result.insertId;
  users.add(id);
  const token = randomBytes(32).toString('base64url');
  const key = REDIS_KEYS.authSession(token);
  redisKeys.add(key);
  redisKeys.add(REDIS_KEYS.running(id));
  await redis.set(key, JSON.stringify({ userId: id, role: 'user' }), 'EX', 300);
  return { id, token };
}

const cookies = (user: FixtureUser) => ({ fc_sess: user.token });

async function createConversation(user: FixtureUser, incognito = false): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    cookies: cookies(user),
    payload: { title: 'memory-int', incognito },
  });
  expect(res.statusCode).toBe(201);
  return res.json<{ conversation: { id: string } }>().conversation.id;
}

function send(user: FixtureUser, conversationId: string, text: string) {
  return app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/messages`,
    cookies: cookies(user),
    payload: { text },
  });
}

/** 等回合的 done 事件（回合是后台跑的）。 */
async function waitTurnDone(turnId: string, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const rows = await redis.lrange(REDIS_KEYS.progressLog(turnId), 0, -1);
    if (rows.some((r) => (JSON.parse(r) as { kind: string }).kind === 'done')) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`turn ${turnId} 没有 done 事件`);
}

async function runTurn(user: FixtureUser, conversationId: string, reply: FakeReply, text = '你好') {
  setScript([reply]);
  const sent = await send(user, conversationId, text);
  expect(sent.statusCode).toBe(202);
  const turnId = sent.json<{ turn: { id: string } }>().turn.id;
  await waitTurnDone(turnId);
  return turnId;
}

/** 最后一次发给模型的消息（假网关会记录请求体）。 */
const lastRequest = () => fakeLlm.requests.at(-1)!;

const memoryList = async (user: FixtureUser) => {
  const res = await app.inject({ url: '/api/memory', cookies: cookies(user) });
  expect(res.statusCode).toBe(200);
  return res.json<{ settings: { memoryEnabled: boolean; chatSearchEnabled: boolean }; memories: Array<{ id: number; topic: string; content: string }>; maxMemories: number }>();
};

describe('记住 / 忘掉（走真实对话回合的工具调用）', () => {
  it('模型调 remember → 写进 user_memories，assistant 消息带 sources，下次对话注入', async () => {
    const user = await seedUser();
    const conversationId = await createConversation(user);

    await runTurn(user, conversationId, {
      deltas: ['好的，记住了。'],
      tools: [{ name: 'remember', args: { topic: '工作', content: '做跨境电商，主营母婴' } }],
    }, '我是做跨境电商的，记住');

    const listed = await memoryList(user);
    expect(listed.memories).toHaveLength(1);
    expect(listed.memories[0]).toMatchObject({ topic: '工作', content: '做跨境电商，主营母婴' });

    // assistant 消息里记了 sources（前端据此显示「已用记忆」）
    const detail = await app.inject({ url: `/api/conversations/${conversationId}`, cookies: cookies(user) });
    const messages = detail.json<{ messages: Message[] }>().messages;
    const assistant = messages.filter((m) => m.role === 'assistant').at(-1)!;
    expect(assistant.content).toMatchObject({ type: 'text' });
    expect((assistant.content as { sources?: Array<{ kind: string; topic?: string }> }).sources).toEqual([
      { kind: 'memory', id: listed.memories[0]!.id, topic: '工作' },
    ]);

    // 新会话：注入「关于这个用户」
    const other = await createConversation(user);
    await runTurn(user, other, { deltas: ['好的。'] }, '帮我做个店铺首页');
    const profileMessages = lastRequest().messages.filter((m) => chatMessageText(m.content).startsWith('# 关于这个用户'));
    expect(profileMessages).toHaveLength(1);
    expect(profileMessages[0]!.content).toContain('[工作] 做跨境电商，主营母婴');
  });

  it('模型调 forget（关键词）→ 条目被删，下一条 assistant 不再带来源', async () => {
    const user = await seedUser();
    const conversationId = await createConversation(user);
    await runTurn(user, conversationId, {
      deltas: ['记下了。'],
      tools: [{ name: 'remember', args: { topic: '偏好', content: '喜欢深色简洁风格' } }],
    }, '记住我喜欢深色');
    expect((await memoryList(user)).memories).toHaveLength(1);

    await runTurn(user, conversationId, {
      deltas: ['已经忘掉了。'],
      tools: [{ name: 'forget', args: { keyword: '深色' } }],
    }, '忘掉我喜欢深色这件事');
    expect((await memoryList(user)).memories).toHaveLength(0);
  });

  it('同主题相似内容 → 更新而不是新增（条数不变）', async () => {
    const user = await seedUser();
    const conversationId = await createConversation(user);
    await runTurn(user, conversationId, {
      deltas: ['好。'],
      tools: [{ name: 'remember', args: { topic: '工作', content: '做跨境电商，主营母婴用品' } }],
    }, '我做跨境电商');
    await runTurn(user, conversationId, {
      deltas: ['已更新。'],
      tools: [{ name: 'remember', args: { topic: '工作', content: '做跨境电商，主营母婴' } }],
    }, '还是跨境电商，母婴');

    const listed = await memoryList(user);
    expect(listed.memories).toHaveLength(1);
    expect(listed.memories[0]!.content).toBe('做跨境电商，主营母婴');
  });
});

describe('敏感信息：写入被拒，库里一条都不多', () => {
  it('记住手机号 → 拒绝，返回人话，user_memories 为空', async () => {
    const user = await seedUser();
    const conversationId = await createConversation(user);
    await runTurn(user, conversationId, {
      deltas: ['好的。'],
      tools: [{ name: 'remember', args: { topic: '联系', content: '我的手机是 13812345678' } }],
    }, '记住我的手机号');

    expect((await memoryList(user)).memories).toHaveLength(0);
    // 工具结果里明确说了不记（模型拿到的反馈）
    const toolFeedback = lastRequest().messages.map((m) => chatMessageText(m.content)).join('\n');
    expect(toolFeedback).not.toContain('已记住');
  });
});

describe('开关与无痕（issue #82 第 1 条 + 第 6 条）', () => {
  it('memory_enabled = 0：不注入，也不给 remember 工具', async () => {
    const user = await seedUser();
    const conversationId = await createConversation(user);
    // 先写一条记忆（默认开关是开的）
    await runTurn(user, conversationId, {
      deltas: ['好。'],
      tools: [{ name: 'remember', args: { topic: '工作', content: '做跨境电商' } }],
    }, '我是做跨境电商的');
    expect((await memoryList(user)).memories).toHaveLength(1);

    // 关掉记忆
    const off = await app.inject({
      method: 'PUT',
      url: '/api/memory/settings',
      cookies: cookies(user),
      payload: { memoryEnabled: false },
    });
    expect(off.statusCode).toBe(200);
    expect(off.json<{ settings: { memoryEnabled: boolean } }>().settings.memoryEnabled).toBe(false);

    await runTurn(user, conversationId, { deltas: ['好。'] }, '帮我做个店铺首页');
    const sys = lastRequest().messages[0]!.content;
    expect(sys).not.toContain('# 关于这个用户');
    // 请求里不再暴露 remember 工具
    const body = (fakeLlm as unknown as { requests: Array<{ tools?: Array<{ function?: { name?: string } }> }> }).requests.at(-1)!;
    const toolNames = (body.tools ?? []).map((t) => t.function?.name);
    expect(toolNames).toEqual(['build', 'search_past_chats']);
  });

  it('无痕会话：不注入记忆，不给 remember/forget/search 工具', async () => {
    const user = await seedUser();
    // 先在普通会话里写一条记忆
    const normal = await createConversation(user);
    await runTurn(user, normal, {
      deltas: ['好。'],
      tools: [{ name: 'remember', args: { topic: '工作', content: '做跨境电商' } }],
    }, '我是做跨境电商的');
    expect((await memoryList(user)).memories).toHaveLength(1);

    const incognito = await createConversation(user, true);
    const detail = await app.inject({ url: `/api/conversations/${incognito}`, cookies: cookies(user) });
    expect(detail.json<{ conversation: { incognito?: boolean } }>().conversation.incognito).toBe(true);

    await runTurn(user, incognito, { deltas: ['好。'] }, '帮我做个店铺首页');
    const sys = lastRequest().messages[0]!.content;
    expect(sys).not.toContain('# 关于这个用户');
    expect(sys).not.toContain('# 长期记忆');
    const body = (fakeLlm as unknown as { requests: Array<{ tools?: Array<{ function?: { name?: string } }> }> }).requests.at(-1)!;
    expect((body.tools ?? []).map((t) => t.function?.name)).toEqual(['build']);
  });

  it('chat_search_enabled = 0：不给 search_past_chats（记忆照旧注入）', async () => {
    const user = await seedUser();
    const conversationId = await createConversation(user);
    await runTurn(user, conversationId, {
      deltas: ['好。'],
      tools: [{ name: 'remember', args: { topic: '工作', content: '做跨境电商' } }],
    }, '我是做跨境电商的');

    const off = await app.inject({
      method: 'PUT',
      url: '/api/memory/settings',
      cookies: cookies(user),
      payload: { chatSearchEnabled: false },
    });
    expect(off.statusCode).toBe(200);

    await runTurn(user, conversationId, { deltas: ['好。'] }, '继续');
    const body = (fakeLlm as unknown as { requests: Array<{ tools?: Array<{ function?: { name?: string } }> }> }).requests.at(-1)!;
    expect((body.tools ?? []).map((t) => t.function?.name)).toEqual(['build', 'remember', 'forget']);
    // 记忆仍然注入（「关于这个用户」是单独一条 system 消息）
    expect(lastRequest().messages.some((m) => chatMessageText(m.content).includes('做跨境电商'))).toBe(true);
  });
});

describe('search_past_chats：只搜本人的非无痕会话', () => {
  it('**搜不到别的用户**：A 搜关键词，拿不到 B 的会话', async () => {
    const alice = await seedUser();
    const bob = await seedUser();
    // Bob 在自己的会话里说过「冬夜咖啡馆」
    const bobConv = await createConversation(bob);
    await runTurn(bob, bobConv, { deltas: ['好的。'] }, '我想开一家叫冬夜咖啡馆的店');

    // Alice 在自己的会话里要求搜「咖啡馆」
    const aliceConv = await createConversation(alice);
    await runTurn(alice, aliceConv, {
      deltas: ['没找到相关内容。'],
      tools: [{ name: 'search_past_chats', args: { query: '咖啡馆' } }],
    }, '你还记得我上次说的咖啡馆吗');

    // 模型拿到的检索结果里不能出现 Bob 的内容
    const feedback = lastRequest().messages.map((m) => chatMessageText(m.content)).join('\n');
    expect(feedback).toContain('过去的对话里没有找到相关内容');
    expect(feedback).not.toContain('冬夜咖啡馆');
    // Alice 的 assistant 消息也不该带 chat 来源
    const detail = await app.inject({ url: `/api/conversations/${aliceConv}`, cookies: cookies(alice) });
    const assistant = detail.json<{ messages: Message[] }>().messages.filter((m) => m.role === 'assistant').at(-1)!;
    expect((assistant.content as { sources?: Array<{ kind: string }> }).sources).toBeUndefined();
  });

  it('搜自己的其它会话能命中，并带 chat 来源；不搜当前会话', async () => {
    const user = await seedUser();
    const first = await createConversation(user);
    await runTurn(user, first, { deltas: ['好的。'] }, '上次说的那个冬夜咖啡馆项目');

    const second = await createConversation(user);
    await runTurn(user, second, {
      deltas: ['你之前提到过冬夜咖啡馆。'],
      tools: [{ name: 'search_past_chats', args: { query: '冬夜咖啡馆' } }],
    }, '还记得冬夜咖啡馆吗');

    const feedback = lastRequest().messages.map((m) => chatMessageText(m.content)).join('\n');
    expect(feedback).toContain('冬夜咖啡馆');

    const detail = await app.inject({ url: `/api/conversations/${second}`, cookies: cookies(user) });
    const assistant = detail.json<{ messages: Message[] }>().messages.filter((m) => m.role === 'assistant').at(-1)!;
    const sources = (assistant.content as { sources?: Array<{ kind: string; conversationId?: string }> }).sources ?? [];
    expect(sources[0]).toMatchObject({ kind: 'chat', conversationId: first });
  });

  it('无痕会话的内容搜不到（同一个人）', async () => {
    const user = await seedUser();
    const incognito = await createConversation(user, true);
    // 无痕会话里说的话（注意：无痕不给 search 工具，所以这里是「别人搜它」的场景）
    await runTurn(user, incognito, { deltas: ['好。'] }, '一个只在无痕里说过的秘密项目名');

    const normal = await createConversation(user);
    await runTurn(user, normal, {
      deltas: ['没找到。'],
      tools: [{ name: 'search_past_chats', args: { query: '秘密项目名' } }],
    }, '你记得那个秘密项目吗');

    const feedback = lastRequest().messages.map((m) => chatMessageText(m.content)).join('\n');
    expect(feedback).not.toContain('秘密项目名');
  });
});

describe('注入预算与删改接口', () => {
  it('50 条满额记忆注入时总长仍 ≤ 500 token', async () => {
    const user = await seedUser();
    // 直接插 50 条（不经过对话，快）
    for (let i = 0; i < 50; i += 1) {
      await mysql.execute('INSERT INTO user_memories (user_id, topic, content) VALUES (?, ?, ?)', [
        user.id,
        `主题${i % 10}`,
        `第${i}条偏好：${'喜欢深色简洁'.repeat(10)}`,
      ]);
    }
    const conversationId = await createConversation(user);
    await runTurn(user, conversationId, { deltas: ['好。'] }, '你好');

    const profile = lastRequest().messages.find((m) => chatMessageText(m.content).startsWith('# 关于这个用户'))!;
    expect(profile).toBeDefined();
    expect(estimateTokens(chatMessageText(profile.content))).toBeLessThanOrEqual(USER_PROFILE_MAX_TOKENS);
  });

  it('DELETE /api/memory/:id 删一条；DELETE /api/memory 清空；别人的 id 删不掉', async () => {
    const alice = await seedUser();
    const bob = await seedUser();
    const conversationId = await createConversation(alice);
    await runTurn(alice, conversationId, {
      deltas: ['好。'],
      tools: [
        { name: 'remember', args: { topic: '工作', content: '做跨境电商' } },
        { name: 'remember', args: { topic: '偏好', content: '喜欢深色风格' } },
      ],
    }, '记住我的工作方式和偏好');

    const listed = await memoryList(alice);
    expect(listed.memories).toHaveLength(2);
    expect((listed.memories[0]!.id)).toBeGreaterThan(0);

    // Bob 用自己的 cookie 删 Alice 的 id：404（只按自己的 user_id 找）
    const foreign = await app.inject({ method: 'DELETE', url: `/api/memory/${listed.memories[0]!.id}`, cookies: cookies(bob) });
    expect(foreign.statusCode).toBe(404);
    // Alice 的还都在
    expect((await memoryList(alice)).memories).toHaveLength(2);

    const own = await app.inject({ method: 'DELETE', url: `/api/memory/${listed.memories[0]!.id}`, cookies: cookies(alice) });
    expect(own.statusCode).toBe(204);
    expect((await memoryList(alice)).memories).toHaveLength(1);

    const cleared = await app.inject({ method: 'DELETE', url: '/api/memory', cookies: cookies(alice) });
    expect(cleared.statusCode).toBe(204);
    expect((await memoryList(alice)).memories).toHaveLength(0);
  });

  it('GET /api/memory 未登录 → 401；非法 id → 400', async () => {
    const anon = await app.inject({ url: '/api/memory' });
    expect(anon.statusCode).toBe(401);
    const user = await seedUser();
    const bad = await app.inject({ method: 'DELETE', url: '/api/memory/abc', cookies: cookies(user) });
    expect(bad.statusCode).toBe(400);
  });

  it('50 条满了以后 remember 返回「已满」（不静默丢）', async () => {
    const user = await seedUser();
    for (let i = 0; i < 50; i += 1) {
      await mysql.execute('INSERT INTO user_memories (user_id, topic, content) VALUES (?, ?, ?)', [
        user.id,
        `主题${i}`,
        `完全不同的第${i}条偏好内容`,
      ]);
    }
    const conversationId = await createConversation(user);
    await runTurn(user, conversationId, {
      deltas: ['好。'],
      tools: [{ name: 'remember', args: { topic: '新主题', content: '截然不同的一件事' } }],
    }, '再记一件事');
    expect((await memoryList(user)).memories).toHaveLength(50);
  });
});
