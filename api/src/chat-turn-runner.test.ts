// 对话回合执行器的视觉输入链路（2026-12）：
//   TurnJob.uploadIds → uploads 表（只取本人）→ 预签名 GET URL → 模型请求的 image_url。
//
// 这里走真实的 executeTurn（假 MySQL / Redis / 本地假网关），证明 runner 真的把
// job.uploadIds 交给了附件解析、并把结果放进了本轮用户消息；解析细节由
// chat-attachments.test.ts 覆盖，提示词格式由 chat-turn.test.ts 覆盖。
import { describe, expect, it } from 'vitest';
import { executeTurn, type TurnJob, type TurnRunnerOptions } from './chat-turn-runner.js';
import { startFakeLlm, type FakeLlm } from './fake-llm.js';
import type { UploadRecord } from './uploads.js';

export const SIGNED_IMAGE_URL =
  'https://files.example.test/uploads/mine/cat.png?X-Amz-Signature=abc';

const CONVERSATION_ID = '01m90z7zq9c26v6p6h7pb3ctkv';

/** 只回答 executeTurn 会碰到的查询；其它一律空结果。 */
function fakeMysql(opts: { incognito?: boolean } = {}) {
  const queries: string[] = [];
  const pool = {
    queries,
    async execute(sql: string, _params?: unknown[]) {
      queries.push(sql);
      if (/FROM user_memories/i.test(sql)) return [[]];
      if (/FROM users/i.test(sql)) {
        return [[{ max_running: null, submits_per_minute: null, daily_token_budget: null, memory_enabled: 0, chat_search_enabled: 0 }]];
      }
      if (/FROM conversations/i.test(sql)) return [[{ incognito: opts.incognito === false ? 0 : 1 }]];
      // 历史：本用例没有更早的消息（本轮消息已落库，这里故意返回空，走「新会话」路径）
      if (/FROM messages/i.test(sql) && /SELECT/i.test(sql)) return [[]];
      if (/INSERT INTO messages/i.test(sql)) return [{ insertId: 1 }];
      return [{}];
    },
  };
  return pool;
}

/** 够用的 Redis 替身：进度事件 pipeline、额度读、清 active 指针。 */
function fakeRedis() {
  const pipe = {
    publish: () => pipe,
    rpush: () => pipe,
    ltrim: () => pipe,
    expire: () => pipe,
    incrby: () => pipe,
    exec: async () => [],
  };
  return {
    multi: () => pipe,
    pipeline: () => pipe,
    get: async () => null,
    set: async () => 'OK',
    eval: async () => 0,
    expire: async () => 1,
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

async function runWith(opts: {
  job?: Partial<TurnJob>;
  records?: UploadRecord[];
  signer?: { getUrl: (objectKey: string, disposition: 'inline' | 'attachment', name: string, contentType: string) => Promise<string> } | null;
}): Promise<{ out: Awaited<ReturnType<typeof executeTurn>>; fakeLlm: FakeLlm; log: ReturnType<typeof fakeLog> }> {
  const fakeLlm = await startFakeLlm(() => ({ deltas: ['图里是一只猫。'] }));
  const mysql = fakeMysql();
  const redis = fakeRedis();
  const log = fakeLog();
  const records = opts.records ?? [];
  const store = {
    list: async (userId: number, ids: string[]) =>
      records.filter((record) => record.userId === userId && ids.includes(record.id)),
  };
  const signer = opts.signer === undefined ? { getUrl: async () => SIGNED_IMAGE_URL } : opts.signer;
  const options: TurnRunnerOptions = {
    mysql: mysql as never,
    redis: redis as never,
    amqpUrl: 'amqp://unused',
    llm: { baseUrl: fakeLlm.baseUrl, apiKey: 'test-key', model: 'test-model', maxOutputTokens: 800 },
    dailyTokenBudget: 1_000_000,
    dailyTokenBudgetPerUser: 1_000_000,
    uploads: { store, signer: signer as never },
  };
  const out = await executeTurn(options, { ...baseJob, ...(opts.job ?? {}) }, log.logger);
  return { out, fakeLlm, log };
}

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
    expect(last.content).toContain('只能读取图片');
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
