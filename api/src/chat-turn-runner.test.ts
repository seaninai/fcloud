// 对话回合执行器的视觉输入链路（2026-12）：
//   TurnJob.uploadIds → uploads 表（只取本人）→ 预签名 GET URL → 模型请求的 image_url。
//
// 这里走真实的 executeTurn（假 MySQL / Redis / 本地假网关），证明 runner 真的把
// job.uploadIds 交给了附件解析、并把结果放进了本轮用户消息；解析细节由
// chat-attachments.test.ts 覆盖，提示词格式由 chat-turn.test.ts 覆盖。
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { REDIS_KEYS, type MessageContent, type TurnToolEvent } from '@fcloud/shared';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildApp } from './app.js';
import { registerAuthRoutes } from './auth.js';
import { executeTurn, MEMORY_TOOL_OUTCOME, previousTaskUnfinished, shouldRequireToolCall, type TurnJob, type TurnRunnerOptions } from './chat-turn-runner.js';
import { startFakeLlm, type FakeLlm } from './fake-llm.js';
import * as taskPublisher from './task-publisher.js';
import { registerTurnRoutes, turnOwnerKey } from './turn-events.js';
import type { UploadRecord } from './uploads.js';

export const SIGNED_IMAGE_URL =
  'https://files.example.test/uploads/mine/cat.png?X-Amz-Signature=abc';

const CONVERSATION_ID = '01m90z7zq9c26v6p6h7pb3ctkv';
const TURN_ID = '01m90z7zq9c26v6p6h7pb3ctkw';
const SESSION_TOKEN = 'a'.repeat(43);

/** 只回答 executeTurn 会碰到的查询；其它一律空结果。
 *
 * `opts.messageRows`：模拟 messages 表里的**历史消息**（按 id 升序）。
 * 只用到其中的 uploads 类消息（与真实查询一致）。
 */
function fakeMysql(opts: { incognito?: boolean; memoryEnabled?: boolean; messageRows?: Array<Record<string, unknown>> } = {}) {
  const queries: string[] = [];
  const assistantMessages: Array<Extract<MessageContent, { type: 'text' }>> = [];
  const pool = {
    queries,
    assistantMessages,
    async execute(sql: string, params: unknown[] = []) {
      queries.push(sql);
      if (/DELETE FROM user_memories/i.test(sql)) return [{ affectedRows: 1 }];
      if (/FROM user_memories/i.test(sql)) return [[]];
      if (/FROM users/i.test(sql)) {
        return [[{
          id: 7, email: 'user@example.test', role: 'user', created_at: new Date(0),
          max_running: null, submits_per_minute: null, daily_token_budget: null,
          memory_enabled: Number(opts.memoryEnabled ?? false), chat_search_enabled: Number(opts.memoryEnabled ?? false),
        }]];
      }
      if (/COUNT\(\*\) AS active FROM tasks/i.test(sql)) return [[{ active: 0 }]];
      if (/SELECT.*FROM tasks/i.test(sql)) return [[]];
      if (/FROM conversations/i.test(sql)) return [[{ id: CONVERSATION_ID, incognito: opts.incognito === false ? 0 : 1 }]];
      // 历史：默认没有更早的消息（本轮消息已落库，这里故意返回空，走「新会话」路径）。
      // 最近几条消息查询（找带图的附件消息）单独走 messageRows（新的在前）。
      if (/FROM messages/i.test(sql) && /SELECT/i.test(sql)) {
        if (/SELECT content FROM messages/i.test(sql) && /ORDER BY id DESC LIMIT/i.test(sql) && opts.messageRows) {
          // 真实 SQL 是 `SELECT content FROM messages ... ORDER BY id DESC LIMIT 6`：新的在前，每行包一层 content。
          return [[...opts.messageRows].reverse().map((row) => ({ content: row }))];
        }
        return [[]];
      }
      if (/INSERT INTO messages/i.test(sql)) {
        assistantMessages.push(JSON.parse(String(params[1])));
        return [{ insertId: 1 }];
      }
      return [{}];
    },
  };
  return pool;
}

/** 够用的 Redis 替身：进度事件 pipeline、额度读、清 active 指针。 */
function fakeRedis(delayToolCommit = false, failToolPublish = false) {
  const replay: string[] = [];
  const published: string[] = [];
  function transaction() {
    let payload: string | undefined;
    let logEntry: string | undefined;
    const pipe = {
      publish: (_channel: string, event: string) => { payload = event; return pipe; },
      rpush: (_key: string, event: string) => { logEntry = event; return pipe; },
      ltrim: () => pipe,
      expire: () => pipe,
      incrby: () => pipe,
      async exec() {
        if (delayToolCommit && payload && JSON.parse(payload).kind === 'tool') await delay(25);
        // 模拟 Redis 抖动（连接重置）：只让 tool 事件发布失败，其他事件照常。
        if (failToolPublish && payload && JSON.parse(payload).kind === 'tool') throw new Error('Connection is closed.');
        if (payload) published.push(payload);
        if (logEntry) replay.push(logEntry);
        return [];
      },
    };
    return pipe;
  }
  return {
    replay,
    published,
    multi: transaction,
    pipeline: transaction,
    get: async (key: string) => {
      if (key === REDIS_KEYS.authSession(SESSION_TOKEN)) return JSON.stringify({ userId: 7, role: 'user' });
      if (key === turnOwnerKey(TURN_ID)) return CONVERSATION_ID;
      return null;
    },
    set: async () => 'OK',
    eval: async (script: string) => script.includes('TOO_MANY_RUNNING') ? 'OK' : 0,
    expire: async () => 1,
    llen: async () => replay.length,
    lrange: async () => replay,
    duplicate: () => Object.assign(new EventEmitter(), {
      connect: async () => {}, subscribe: async () => {}, disconnect: () => {},
    }),
  };
}

function fakeLog() {
  const records: Array<Record<string, unknown>> = [];
  const logger = {
    info: (obj: Record<string, unknown>) => { records.push(obj); },
    warn: (obj: Record<string, unknown>) => { records.push(obj); },
    error: (obj: Record<string, unknown>) => { records.push(obj); },
  };
  return { logger: logger as never, records };
}

function uploadRecord(over: Partial<UploadRecord> & { id: string }): UploadRecord {
  return {
    userId: 7,
    name: `${over.id}.png`,
    size: 10,
    contentType: 'image/png',
    objectKey: `${over.id}/${over.id}.png`,
    ...over,
  };
}

const baseJob: TurnJob = {
  turnId: 'turn-vision',
  conversationId: CONVERSATION_ID,
  messageId: '1',
  userId: 7,
  text: '图里是什么？',
};

function turnOptions(fakeLlm: FakeLlm, mysql: ReturnType<typeof fakeMysql>, redis: ReturnType<typeof fakeRedis>): TurnRunnerOptions {
  return {
    mysql: mysql as never,
    redis: redis as never,
    amqpUrl: 'amqp://unused',
    llm: { baseUrl: fakeLlm.baseUrl, apiKey: 'test-key', model: 'test-model', maxOutputTokens: 800 },
    dailyTokenBudget: 1_000_000,
    dailyTokenBudgetPerUser: 1_000_000,
  };
}

async function runWith(opts: {
  job?: Partial<TurnJob>;
  records?: UploadRecord[];
  signer?: { getUrl: (objectKey: string, disposition: 'inline' | 'attachment', name: string, contentType: string) => Promise<string> } | null;
  /** 历史消息（含 uploads 类）：验证历史图片接力。 */
  messageRows?: Array<Record<string, unknown>>;
}): Promise<{ out: Awaited<ReturnType<typeof executeTurn>>; fakeLlm: FakeLlm; log: ReturnType<typeof fakeLog> }> {
  const fakeLlm = await startFakeLlm(() => ({ deltas: ['图里是一只猫。'] }));
  const mysql = fakeMysql(opts.messageRows ? { messageRows: opts.messageRows } : {});
  const redis = fakeRedis();
  const log = fakeLog();
  const records = opts.records ?? [];
  const store = {
    list: async (userId: number, ids: string[]) =>
      records.filter((record) => record.userId === userId && ids.includes(record.id)),
  };
  const signer = opts.signer === undefined ? { getUrl: async () => SIGNED_IMAGE_URL } : opts.signer;
  const options: TurnRunnerOptions = {
    ...turnOptions(fakeLlm, mysql, redis),
    uploads: { store, signer: signer as never },
  };
  const out = await executeTurn(options, { ...baseJob, ...(opts.job ?? {}) }, log.logger);
  return { out, fakeLlm, log };
}

describe('executeTurn：历史消息里的图片接力（2026-12）', () => {
  it('当前消息没带图、前一条带图 → 把前一条的图附到本轮消息上', async () => {
    const { out, fakeLlm, log } = await runWith({
      // 用户上一条传了作业照片，这一条只说「直接写出答案」
      job: { text: '不用做文件，直接写出答案给我', uploadIds: [] },
      messageRows: [
        { type: 'text', text: '打勾的写了，过程简短一点' },
        { type: 'uploads', uploadIds: ['hw'] },
      ],
      records: [uploadRecord({ id: 'hw', name: '作业.png', objectKey: 'hw/hw.png' })],
    });
    expect(out.status, out.error ?? 'no error').toBe('done');
    const last = fakeLlm.requests.at(-1)!.messages.at(-1)!;
    expect(Array.isArray(last.content)).toBe(true);
    expect(last.content).toEqual([
      { type: 'text', text: expect.stringContaining('不用做文件，直接写出答案给我') },
      { type: 'image_url', image_url: { url: SIGNED_IMAGE_URL } },
    ]);
    // 文字说明里要告诉模型图来自前面的消息（否则它会说「图片没传上来」）
    expect(JSON.stringify(last.content)).toContain('来自前面消息');
    // 日志仍然只有张数
    expect(JSON.stringify(log.records)).not.toContain(SIGNED_IMAGE_URL);
    await fakeLlm.close();
  });

  it('当前消息自己带了图 → 历史图也一起附上，本轮图在后（不再丢掉前面的图）', async () => {
    const { out, fakeLlm } = await runWith({
      job: { text: '这张呢', uploadIds: ['now'] },
      messageRows: [
        { type: 'text', text: '上一题' },
        { type: 'uploads', uploadIds: ['hw'] },
      ],
      records: [
        uploadRecord({ id: 'hw', name: '作业.png', objectKey: 'hw/hw.png' }),
        uploadRecord({ id: 'now', name: '现在.png', objectKey: 'now/now.png' }),
      ],
      // 这个用例要看「哪张是哪张」，所以签名器把 objectKey 嵌进 URL
      signer: { getUrl: async (objectKey) => `https://files.example.test/uploads/${objectKey}?X-Amz-Signature=abc` },
    });
    expect(out.status, out.error ?? 'no error').toBe('done');
    const last = fakeLlm.requests.at(-1)!.messages.at(-1)!;
    expect(Array.isArray(last.content)).toBe(true);
    const parts = last.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    const images = parts.filter((part) => part.type === 'image_url');
    expect(images).toHaveLength(2);
    // 第 1 张是历史图（hw），第 2 张是本轮图（now）：note 里写明「第 1 张为前文消息…第 2 张为本轮」
    expect(images[0]!.image_url!.url).toContain('/hw/hw.png');
    expect(images[1]!.image_url!.url).toContain('/now/now.png');
    const text = parts.find((part) => part.type === 'text')!;
    expect(text.text).toContain('附图共 2 张');
    expect(text.text).toContain('第 1 张为前文消息上传的历史图片（作业.png）');
    expect(text.text).toContain('第 2 张为本轮新上传的图片（现在.png）');
    // 历史消息数组里不能出现图片（保护 Prompt Cache 前缀）
    const history = fakeLlm.requests.at(-1)!.messages.slice(0, -1);
    expect(JSON.stringify(history)).not.toContain('image_url');
    await fakeLlm.close();
  });

  it('历史里没有附件消息（超过窗口 / 从没传过图）→ 本轮仍是纯文字', async () => {
    const { out, fakeLlm } = await runWith({
      job: { text: '你好', uploadIds: [] },
      messageRows: [{ type: 'text', text: '在吗' }],
      records: [],
    });
    expect(out.status, out.error ?? 'no error').toBe('done');
    const last = fakeLlm.requests.at(-1)!.messages.at(-1)!;
    expect(Array.isArray(last.content)).toBe(false);
    await fakeLlm.close();
  });
});

describe('executeTurn：uploadIds → 预签名图片 → image_url', () => {
  it('本人的图片进入最后一条 user 消息；别人的 / 不存在的 id 跳过', async () => {
    const { out, fakeLlm, log } = await runWith({
      job: { uploadIds: ['mine', 'foreign', 'missing'] },
      records: [
        uploadRecord({ id: 'mine', name: 'cat.png', objectKey: 'mine/cat.png' }),
        uploadRecord({ id: 'foreign', userId: 99, name: 'secret.png', objectKey: 'foreign/secret.png' }),
      ],
    });
    expect(out.status, out.error ?? 'no error').toBe('done');
    expect(out.reply).toBe('图里是一只猫。');

    const request = fakeLlm.requests.at(-1)!;
    const last = request.messages.at(-1)!;
    expect(last.role).toBe('user');
    expect(Array.isArray(last.content)).toBe(true);
    expect(last.content).toEqual([
      { type: 'text', text: '图里是什么？' },
      { type: 'image_url', image_url: { url: SIGNED_IMAGE_URL } },
    ]);
    // system 提示要求直接看图，不许说看不到附件
    const system = request.messages[0]!;
    expect(JSON.stringify(system.content)).toContain('图片输入');

    // 日志只有张数，没有 URL / 文件名
    const logged = JSON.stringify(log.records);
    expect(logged).not.toContain(SIGNED_IMAGE_URL);
    expect(logged).not.toContain('secret.png');
    expect(logged).toContain('"images":1');
    await fakeLlm.close();
  });

  it('非图片附件不传内容，但本轮文字里带一句说明', async () => {
    const { out, fakeLlm } = await runWith({
      job: { uploadIds: ['doc'] },
      records: [
        uploadRecord({ id: 'doc', name: '报告.pdf', contentType: 'application/pdf', objectKey: 'doc/report.pdf' }),
      ],
    });
    expect(out.status, out.error ?? 'no error').toBe('done');
    const last = fakeLlm.requests.at(-1)!.messages.at(-1)!;
    expect(typeof last.content).toBe('string');
    expect(last.content).toContain('报告.pdf');
    expect(last.content).toContain('聊天里读不到');
    await fakeLlm.close();
  });

  it('S3 未配置（signer=null）不崩：回合照常完成，只走文字', async () => {
    const { out, fakeLlm } = await runWith({
      job: { uploadIds: ['mine'] },
      records: [uploadRecord({ id: 'mine', name: 'cat.png' })],
      signer: null,
    });
    expect(out.status, out.error ?? 'no error').toBe('done');
    expect(out.reply).toBe('图里是一只猫。');
    const last = fakeLlm.requests.at(-1)!.messages.at(-1)!;
    expect(typeof last.content).toBe('string');
    expect(last.content).toContain('无法读取');
    await fakeLlm.close();
  });

  it('没有 uploadIds 时请求与以前完全一致（user content 是字符串）', async () => {
    const { fakeLlm } = await runWith({});
    const last = fakeLlm.requests.at(-1)!.messages.at(-1)!;
    expect(last.content).toBe('图里是什么？');
    await fakeLlm.close();
  });
});

function toolEvents(frames: string[]): TurnToolEvent[] {
  return frames.map((frame) => JSON.parse(frame)).filter((event) => event.kind === 'tool');
}

describe('executeTurn：工具事件直播、回放与消息历史', () => {
  it('搜索、抓取和 HTTP 失败在模型续问之前写入事件，并由 SSE 回放', async () => {
    const query = 'site:example.test 产品  发布记录';
    const pageUrl = 'https://example.test/news?view=full';
    const missingUrl = 'https://example.test/missing';
    const mysql = fakeMysql();
    const redis = fakeRedis(true);
    const beforeFeedback: number[] = [];
    const fakeLlm = await startFakeLlm((request) => {
      beforeFeedback.push(toolEvents(redis.replay).length);
      if (request === 0) return { tools: [{ name: 'web_search', args: { query, count: 1 } }] };
      if (request === 1) return { tools: [{ name: 'web_fetch', args: { url: pageUrl } }] };
      if (request === 2) return { tools: [{ name: 'web_fetch', args: { url: missingUrl } }] };
      return { thought: '正在比较资料。', deltas: ['已读取公开资料。'] };
    });
    onTestFinished(() => fakeLlm.close());

    const options = turnOptions(fakeLlm, mysql, redis);
    options.webSearch = {
      fetchImpl: async (url) => new Response(
        url === pageUrl ? '<p>发布记录正文</p>' : url === missingUrl ? '<p>不存在</p>' :
          `<li class="b_algo"><h2><a href="${pageUrl}">产品 发布记录</a></h2><p>发布记录摘要</p></li>`,
        { status: url === missingUrl ? 404 : 200, headers: { 'content-type': 'text/html' } },
      ),
      lookup: async () => [{ address: '93.184.216.34' }],
    };
    const turn = await executeTurn(options, { ...baseJob, turnId: TURN_ID }, fakeLog().logger);
    expect(turn.status).toBe('done');
    expect(beforeFeedback).toEqual([0, 1, 2, 3]);
    expect(fakeLlm.requests[1]!.messages.at(-1)?.content).toContain('发布记录摘要');
    expect(fakeLlm.requests[2]!.messages.at(-1)?.content).toContain('发布记录正文');
    expect(fakeLlm.requests[3]!.messages.at(-1)?.content).toContain('HTTP 404');

    const events = toolEvents(redis.replay);
    expect(toolEvents(redis.published)).toEqual(events);
    expect(events.map((event) => event.data)).toEqual([
      { name: 'web_search', target: query, summary: `web_search ${query}`, ok: true, durationMs: expect.any(Number) },
      { name: 'web_fetch', target: pageUrl, summary: `web_fetch ${pageUrl}`, ok: true, durationMs: expect.any(Number) },
      { name: 'web_fetch', target: missingUrl, summary: `web_fetch ${missingUrl}`, ok: false, durationMs: expect.any(Number) },
    ]);
    for (const event of events) {
      expect(event).toMatchObject({ v: 1, turnId: TURN_ID, kind: 'tool' });
      expect(Date.parse(event.ts)).not.toBeNaN();
      expect(event.data.durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(events.map((event) => event.seq)).toEqual([3, 5, 7]);
    const thoughts = redis.replay.map((frame) => JSON.parse(frame)).filter((event) => event.kind === 'thought');
    expect(thoughts.map(({ data }) => [data.text, data.activity])).toEqual([
      ['正在联网搜索…', true], ['正在读取网页…', true], ['正在读取网页…', true], ['正在比较资料。', undefined],
    ]);
    expect(mysql.assistantMessages).toEqual([{
      type: 'text', text: '已读取公开资料。', thought: { ms: expect.any(Number), text: '正在比较资料。' }, toolEvents: events,
    }]);

    const app = buildApp({ mysql: async () => {}, redis: async () => {}, rabbitmq: async () => {} });
    onTestFinished(() => app.close());
    registerAuthRoutes(app, { mysql: options.mysql, redis: options.redis, cookieSecure: false });
    registerTurnRoutes(app, { mysql: options.mysql, redis: options.redis });
    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const replay = await fetch(`${origin}/api/turns/${TURN_ID}/events?conversationId=${CONVERSATION_ID}`, {
      headers: { cookie: `fc_sess=${SESSION_TOKEN}` }, signal: AbortSignal.timeout(2000),
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get('content-type')).toContain('text/event-stream');
    const payloads = (await replay.text()).split('\n').filter((row) => row.startsWith('data: ')).map((row) => row.slice(6));
    expect(toolEvents(payloads)).toEqual(events);
    expect(JSON.parse(payloads.at(-1)!).kind).toBe('done');
  });

  it('省略记忆值和签名网址，构建失败时仍将过程写入助理消息', async () => {
    const credentialUrls = ['X-Amz-Signature', 'CLIENT_SECRET', 'id%5Ftoken', 'Secret_Key', 'client_assertion', 'SESSION_TOKEN']
      .map((key) => `https://example.test/private?${key}=x`);
    const mysql = fakeMysql({ incognito: false, memoryEnabled: true });
    const redis = fakeRedis();
    const brief = '开源项目介绍页'.repeat(10);
    const publish = vi.spyOn(taskPublisher, 'publishTask').mockRejectedValueOnce(new Error('mock enqueue failure'));
    onTestFinished(() => publish.mockRestore());
    const fakeLlm = await startFakeLlm((request) => {
      if (request === 0) return { tools: [
        { name: 'remember', args: { topic: '联系人', content: '密码: 合成测试值' } },
        { name: 'forget', args: { keyword: '内部备注' } },
        { name: 'search_past_chats', args: { query: '公开项目介绍' } },
        ...credentialUrls.map((url) => ({ name: 'web_fetch', args: { url } })),
      ] };
      return { build: { type: 'site', brief } };
    });
    onTestFinished(() => fakeLlm.close());
    const options = turnOptions(fakeLlm, mysql, redis);
    options.webSearch = {
      fetchImpl: async () => new Response('<p>fixture</p>', { headers: { 'content-type': 'text/html' } }),
      lookup: async () => [{ address: '93.184.216.34' }],
    };
    const turn = await executeTurn(options, { ...baseJob, turnId: TURN_ID }, fakeLog().logger);
    expect(turn.status).toBe('failed');
    expect(publish).toHaveBeenCalledTimes(1);
    const events = toolEvents(redis.replay);
    expect(events.map(({ data }) => [data.name, data.ok, data.target])).toEqual([
      ['remember', false, MEMORY_TOOL_OUTCOME.remember.fail],
      ['forget', true, MEMORY_TOOL_OUTCOME.forget.ok],
      ['search_past_chats', true, '公开项目介绍'],
      ...credentialUrls.map(() => ['web_fetch', true, undefined]),
      ['build', false, `site · ${brief}`.slice(0, 60)],
    ]);
    expect(mysql.assistantMessages).toEqual([{ type: 'text', text: '回复失败，请稍后再试', toolEvents: events }]);
    const persisted = JSON.stringify({ messages: mysql.assistantMessages, replay: redis.replay });
    for (const sensitive of ['合成测试值', '联系人', '内部备注', ...credentialUrls]) expect(persisted).not.toContain(sensitive);
    expect(JSON.parse(redis.replay.at(-1)!).data.status).toBe('failed');
  });

  it('工具事件发布失败（Redis 抖动）不影响回合：结果仍回灌、回合仍是 done', async () => {
    const query = 'redis 抖动时的搜索';
    const mysql = fakeMysql();
    // 只让 tool 事件发布失败，模拟 emitters 里 Redis 连接重置。
    const redis = fakeRedis(false, true);
    const fakeLlm = await startFakeLlm((request) => request === 0
      ? { tools: [{ name: 'web_search', args: { query, count: 1 } }] }
      : { deltas: ['按搜索结果回答。'] });
    onTestFinished(() => fakeLlm.close());
    const log = fakeLog();

    const options = turnOptions(fakeLlm, mysql, redis);
    options.webSearch = {
      fetchImpl: async () => new Response(
        '<li class="b_algo"><h2><a href="https://example.test/a">redis 抖动 搜索</a></h2><p>搜索结果摘要</p></li>',
        { headers: { 'content-type': 'text/html' } },
      ),
      lookup: async () => [{ address: '93.184.216.34' }],
    };

    const turn = await executeTurn(options, { ...baseJob, turnId: TURN_ID }, log.logger);

    // 关键：发事件失败不能把整轮判死，工具结果必须仍然回灌给模型。
    expect(turn.status, turn.error ?? 'no error').toBe('done');
    expect(turn.reply).toBe('按搜索结果回答。');
    expect(fakeLlm.requests[1]!.messages.at(-1)?.content).toContain('搜索结果摘要');
    // 降级成一条 warn，且 warn 里不带任何搜索内容。
    expect(log.records.some((record) => record.tool === 'web_search')).toBe(true);
    expect(JSON.stringify(log.records)).not.toContain(query);
    // 没有 tool 事件被记下来（发布失败），但回合正常收尾。
    expect(toolEvents(redis.replay)).toEqual([]);
    expect(JSON.parse(redis.replay.at(-1)!).kind).toBe('done');
    expect(JSON.parse(redis.replay.at(-1)!).data.status).toBe('done');
  });
});

describe('3.24.1：「继续」必须真的干活（runner 层）', () => {
  const fakeTaskMysql = (status: string | null) => ({
    async execute() {
      if (status === null) throw new Error('db down');
      return [[{ status }]];
    },
  });

  it('previousTaskUnfinished：只有失败 / 取消算没做完；还在跑的不算（避免开重复任务）', async () => {
    for (const s of ['failed', 'canceled']) {
      expect(await previousTaskUnfinished(fakeTaskMysql(s) as never, 'c1'), s).toBe(true);
    }
    for (const s of ['done', 'verifying', 'queued', 'running']) {
      expect(await previousTaskUnfinished(fakeTaskMysql(s) as never, 'c1'), s).toBe(false);
    }
    // 从没发起过任务
    expect(await previousTaskUnfinished({ execute: async () => [[]] } as never, 'c1')).toBe(false);
    // 查库失败当作没有上一个任务（不能因此把回合搞挂）
    expect(await previousTaskUnfinished(fakeTaskMysql(null) as never, 'c1')).toBe(false);
  });

  it('shouldRequireToolCall：只有「上个任务未完成 + 短续做指令」才强制调工具', () => {
    expect(shouldRequireToolCall('继续', true)).toBe(true);
    expect(shouldRequireToolCall('接着做', true)).toBe(true);
    expect(shouldRequireToolCall('重做', true)).toBe(true);
    // 上一个任务已经成功：用户说继续不必强制重开
    expect(shouldRequireToolCall('继续', false)).toBe(false);
    // 上一轮失败了，但这是一句新的正常需求
    expect(shouldRequireToolCall('帮我做一个周报文档', true)).toBe(false);
  });
});
