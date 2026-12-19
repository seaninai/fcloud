// 聊天 agent 的多轮图片上下文（2026-12）。
//
// 线上两个真实场景：
//   ① 用户传了 4 张作业照片，下一条说「不用做文件，直接写出答案」——图片只在第一条消息里发过，
//      第二回合的请求里没有 image_url，模型于是回「图片没有传上来，我看不到」；
//   ② 第 1 轮发图 A（「这是要求」），第 2 轮再发图 B（「这是模板，按刚才的要求做」）——旧逻辑
//      只在「本轮一张图都没有」时才补历史图，于是图 A 被丢掉，模型只看得到 B。
//
// 修复后的口径：
//   1. 历史里确实记着 upload id（conversations.ts 写的是独立的 {type:'uploads', uploadIds} 消息）；
//   2. 窗口 EARLIER_IMAGE_WINDOW_MESSAGES（10 条消息）内**所有**带图消息的图都由近到远收上来；
//   3. 最新一条用户消息统一挂「本轮新图 + 近期历史图」，总上限 CHAT_MAX_IMAGES（8 张）：
//      本轮新图优先占名额，剩余名额按由近到远补历史图；note 里按顺序标清每张图的出处；
//   4. 超出上限时明确说「前面消息里还有 N 张更早的图片没附上」，不静默截断；
//   5. 历史消息保持纯文字 + 固定锚点：**不放图片、不放会变的预签名 URL**（保护 Prompt Cache 前缀）。
import { describe, expect, it, vi } from 'vitest';
import {
  CHAT_MAX_IMAGES,
  EARLIER_IMAGE_MAX,
  EARLIER_IMAGE_WINDOW_MESSAGES,
  resolveChatAttachments,
  type ChatUploadsDeps,
} from './chat-attachments.js';
import { ATTACHMENTS_ANCHOR, chatSystemPrompt, historyEntries } from './chat-turn.js';
import { readEarlierImageUploadIds } from './chat-turn-runner.js';
import type { UploadRecord } from './uploads.js';

const SIGNED = (objectKey: string): string => `https://files.example.test/${objectKey}?X-Amz-Signature=sig`;

const image = (id: string, over: Partial<UploadRecord> = {}): UploadRecord => ({
  id,
  userId: 7,
  name: `${id}.png`,
  size: 12,
  contentType: 'image/png',
  objectKey: `${id}/${id}.png`,
  ...over,
});

/** 只回答 messages 查询的假 MySQL：rows 从新到旧（与 ORDER BY id DESC 一致）。
 *  每行按真实模型包一层 `content`（SELECT content FROM messages）。
 */
function fakeMysql(rows: Array<{ type?: string; uploadIds?: unknown } | string | null>) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  return {
    queries,
    execute: vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (/FROM messages/i.test(sql)) return [rows.map((row) => ({ content: row }))];
      return [[]];
    }),
  };
}

function deps(records: UploadRecord[]) {
  const getUrl = vi.fn(async (objectKey: string, disposition: string, name: string, contentType: string) =>
    `https://files.example.test/${objectKey}?sig=${disposition}-${contentType}-${name}`);
  const uploads: ChatUploadsDeps = {
    store: { list: vi.fn(async (userId: number, ids: string[]) => records.filter((r) => r.userId === userId && ids.includes(r.id))) },
    signer: { putUrl: vi.fn(), getUrl },
  };
  return { uploads, getUrl };
}

describe('readEarlierImageUploadIds：窗口内前面消息里的图片（由近到远）', () => {
  it('窗口内多条带图消息的图都收上来，最近的在前；排除本轮已有的 id', async () => {
    // 新的在前：第 2 轮（b1,b2）、第 1 轮（a1,a2）
    const mysql = fakeMysql([
      { type: 'uploads', uploadIds: ['b1', 'b2'] },
      { type: 'uploads', uploadIds: ['a1', 'a2'] },
    ]);
    const ids = await readEarlierImageUploadIds(mysql as never, 'c1', ['b2']);
    expect(ids).toEqual(['b1', 'a1', 'a2']);
    // SQL 只看最近 EARLIER_IMAGE_WINDOW_MESSAGES 条
    expect(mysql.queries[0]!.sql).toContain(`LIMIT ${EARLIER_IMAGE_WINDOW_MESSAGES}`);
    expect(EARLIER_IMAGE_WINDOW_MESSAGES).toBe(10);
  });

  it('窗口内重复的 uploadId 只收一次（同一张图被两条消息引用不会占两次名额）', async () => {
    const mysql = fakeMysql([
      { type: 'uploads', uploadIds: ['dup', 'dup', 'x'] },
      { type: 'uploads', uploadIds: ['dup'] },
    ]);
    expect(await readEarlierImageUploadIds(mysql as never, 'c1')).toEqual(['dup', 'x']);
  });

  it('窗口内所有非本轮候选都收上来，避免 PDF/Word 文档把更早的图片挤掉（上限在过滤图片后再截）', async () => {
    const mysql = fakeMysql([
      { type: 'uploads', uploadIds: Array.from({ length: EARLIER_IMAGE_MAX + 2 }, (_, i) => `h${i}`) },
    ]);
    const ids = await readEarlierImageUploadIds(mysql as never, 'c1');
    expect(ids).toHaveLength(EARLIER_IMAGE_MAX + 2);
    expect(EARLIER_IMAGE_MAX).toBe(8);
    expect(CHAT_MAX_IMAGES).toBe(8);

    // 实测：8 份 PDF 文档在前 + 1 张图片在后，图片绝不能被文档挤掉
    const records: UploadRecord[] = [
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `doc${i}`, userId: 7, name: `f${i}.pdf`, contentType: 'application/pdf', size: 100, objectKey: `u/doc${i}`, createdAt: '',
      })),
      { id: 'img1', userId: 7, name: 'req.png', contentType: 'image/png', size: 100, objectKey: 'u/img1', createdAt: '' },
    ];
    const { uploads } = deps(records);
    const out = await resolveChatAttachments({
      uploads, userId: 7, uploadIds: [], earlierImageUploadIds: [...records.map((r) => r.id)],
    });
    expect(out.images).toHaveLength(1);
    expect(out.images[0]).toContain('u/img1');
  });

  it('trimLastUser / trimLastUserEntries 能剥掉带附件锚点的本轮 user 消息（不发两条重复 user）', async () => {
    const { trimLastUser, trimLastUserEntries } = await import('./chat-turn-runner.js');
    const { ATTACHMENTS_ANCHOR } = await import('./chat-turn.js');
    const entries = [
      { role: 'user', content: `第一轮\n${ATTACHMENTS_ANCHOR}`, kind: 'user-text' },
      { role: 'assistant', content: '收到', kind: 'assistant-text' },
      { role: 'user', content: `第二轮\n${ATTACHMENTS_ANCHOR}`, kind: 'user-text' },
    ];
    expect(trimLastUserEntries(entries, '第二轮')).toHaveLength(2);
    expect(trimLastUser(entries, '第二轮')).toHaveLength(2);
  });

  it('历史里没有附件消息 / 字段形状不对 / 查库失败 → 返回空，不影响回合', async () => {
    expect(await readEarlierImageUploadIds(fakeMysql([]) as never, 'c1')).toEqual([]);
    expect(await readEarlierImageUploadIds(fakeMysql([null, {}]) as never, 'c1')).toEqual([]);
    // 老消息 content 是字符串也能解析（向后兼容：没有 uploadIds 字段就当没有图片）
    expect(await readEarlierImageUploadIds(fakeMysql(['{"type":"text","text":"x"}']) as never, 'c1')).toEqual([]);
    const broken = { execute: vi.fn(async () => { throw new Error('db down'); }) };
    expect(await readEarlierImageUploadIds(broken as never, 'c1')).toEqual([]);
  });
});

describe('历史图 + 本轮图合并到最新一条用户消息（总上限 8 张）', () => {
  it('本轮有图 + 历史有图 → 两张都附上，历史在前、本轮在后，note 标清出处顺序', async () => {
    const { uploads, getUrl } = deps([image('a1'), image('a2'), image('now')]);
    const mysql = fakeMysql([
      { type: 'uploads', uploadIds: ['b1'] }, // 本轮（runner 已排除）
      { type: 'uploads', uploadIds: ['a1', 'a2'] },
    ]);
    const earlier = await readEarlierImageUploadIds(mysql as never, 'c1', ['b1']);
    const out = await resolveChatAttachments({ uploads, userId: 7, uploadIds: ['now'], earlierImageUploadIds: earlier });
    expect(out.imageCount).toBe(3);
    expect(out.earlierImageCount).toBe(2);
    // 最终顺序：历史图在前（由近到远），本轮图在后（签名顺序不影响最终顺序）
    expect(out.images.map((url) => url.split('/')[3])).toEqual(['a1', 'a2', 'now']);
    expect(out.note).toContain('附图共 3 张');
    expect(out.note).toContain('第 1~2 张为前文消息上传的历史图片');
    expect(out.note).toContain('第 3 张为本轮新上传的图片');
  });

  it('本轮 6 张 + 历史 4 张 → 保留本轮 6 张 + 历史最新 2 张，并提示省略了更早的图', async () => {
    const records = [
      ...Array.from({ length: 4 }, (_, i) => image(`h${i}`)),
      ...Array.from({ length: 6 }, (_, i) => image(`n${i}`)),
    ];
    const { uploads } = deps(records);
    const out = await resolveChatAttachments({
      uploads,
      userId: 7,
      uploadIds: ['n0', 'n1', 'n2', 'n3', 'n4', 'n5'],
      earlierImageUploadIds: ['h0', 'h1', 'h2', 'h3'],
    });
    expect(out.imageCount).toBe(8);
    expect(out.earlierImageCount).toBe(2);
    expect(out.images.slice(0, 2).map((url) => url.split('/')[3])).toEqual(['h0', 'h1']);
    expect(out.images.slice(2).map((url) => url.split('/')[3])).toEqual(['n0', 'n1', 'n2', 'n3', 'n4', 'n5']);
    expect(out.note).toContain('前面消息里还有 2 张更早的图片没附上');
  });

  it('本轮已满 8 张 → 不补历史图，且明确说历史图没附上', async () => {
    const records = [image('h1'), ...Array.from({ length: 8 }, (_, i) => image(`n${i}`))];
    const { uploads, getUrl } = deps(records);
    const out = await resolveChatAttachments({
      uploads,
      userId: 7,
      uploadIds: Array.from({ length: 8 }, (_, i) => `n${i}`),
      earlierImageUploadIds: ['h1'],
    });
    expect(out.imageCount).toBe(8);
    expect(out.earlierImageCount).toBe(0);
    expect(getUrl).toHaveBeenCalledTimes(8);
    expect(out.note).toContain('前面消息里还有 1 张更早的图片没附上');
  });

  it('历史里有图 + 本轮无图 → 只附历史图（旧场景「不用做文件，直接写答案」仍然正常）', async () => {
    const { uploads, getUrl } = deps([image('hw1'), image('hw2')]);
    const earlier = await readEarlierImageUploadIds(fakeMysql([
      { type: 'uploads', uploadIds: ['hw1', 'hw2'] },
    ]) as never, 'c1', []);
    const out = await resolveChatAttachments({ uploads, userId: 7, uploadIds: [], earlierImageUploadIds: earlier });
    expect(out.imageCount).toBe(2);
    expect(out.earlierImageCount).toBe(2);
    expect(getUrl).toHaveBeenCalledTimes(2);
    expect(out.note).toContain('来自前面消息');
    expect(out.note).toContain('图片没传上来');
  });

  it('窗口里没有带图消息（超过 10 条 / 从没传过图）→ 本轮仍是纯文字', async () => {
    const earlier = await readEarlierImageUploadIds(fakeMysql([]) as never, 'c1', []);
    expect(earlier).toEqual([]);
    const { uploads, getUrl } = deps([]);
    const out = await resolveChatAttachments({ uploads, userId: 7, uploadIds: [], earlierImageUploadIds: earlier });
    expect(out.imageCount).toBe(0);
    expect(out.earlierImageCount).toBe(0);
    expect(getUrl).not.toHaveBeenCalled();
    expect(out.note).toBeNull();
  });
});

describe('Prompt Cache：历史消息前缀只有纯文字 + 固定锚点', () => {
  it('历史里的附件消息只留固定锚点：不出现图片、不出现预签名 URL（图片只在最新一条用户消息里）', () => {
    const rows = [
      { role: 'user', content: { type: 'text', text: '这是要求' } },
      { role: 'user', content: { type: 'uploads', uploadIds: ['a1'] } },
      { role: 'assistant', content: { type: 'text', text: '收到' } },
      { role: 'user', content: { type: 'text', text: '这是模板，按刚才的要求做' } },
      { role: 'user', content: { type: 'uploads', uploadIds: ['b1'] } },
    ];
    const entries = historyEntries(rows);
    // 两条用户原话（各自后面接上附件锚点）+ 一条助手回复；图片与 URL 都不进历史
    expect(entries).toHaveLength(3);
    expect(entries[0]!.content).toBe(`这是要求\n${ATTACHMENTS_ANCHOR}`);
    expect(entries[1]!.content).toBe('收到');
    expect(entries[2]!.content).toBe(`这是模板，按刚才的要求做\n${ATTACHMENTS_ANCHOR}`);
    for (const entry of entries) {
      expect(typeof entry.content).toBe('string');
      expect(entry.content).not.toContain('https://');
      expect(entry.content).not.toContain('X-Amz-Signature');
      expect(entry.content).not.toContain('image_url');
    }
  });

  it('带图轮次的系统提示里，历史图片的说法不依赖本次签名 URL / 张数变化', () => {
    const withImages = chatSystemPrompt(undefined, { images: true });
    const withoutImages = chatSystemPrompt(undefined, { images: false });
    // 同一段提示词不随「本轮几张图」变化：张数、URL、文件名都不进 system（否则前缀命中率掉）
    expect(withImages).not.toMatch(/https?:\/\//);
    expect(withImages).not.toContain('X-Amz-Signature');
    expect(withImages).not.toMatch(/\d+\s*张图/);
    expect(withoutImages).not.toContain('# 图片输入');
  });

  it('签名 URL 不进日志（只记张数 / 历史图张数）', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const log = { info: (obj: Record<string, unknown>) => { calls.push(obj); } } as never;
    const { uploads } = deps([image('a1'), image('now')]);
    await resolveChatAttachments({
      uploads, userId: 7, uploadIds: ['now'], earlierImageUploadIds: ['a1'], log,
    });
    const logged = JSON.stringify(calls);
    expect(logged).not.toContain('https://');
    expect(logged).not.toContain('X-Amz-Signature');
    expect(calls.at(-1)).toMatchObject({ images: 2, earlierImages: 1, earlierImageCount: 1 });
  });
});
