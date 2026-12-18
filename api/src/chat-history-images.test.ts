// 2026-12 bug：上一条消息带了图片，用户下一条说「不用做文件，直接写出答案给我」，
// 模型回答「图片没有传上来，我看不到」。
//
// 原因：只有当前这条消息的附件（job.uploadIds → resolveChatAttachments）会发给模型，
// 历史消息里的图片不会再带上。这里覆盖修复后的历史图片接力逻辑：
//   1. 历史里确实记着 upload id（conversations.ts 写的是独立的 {type:'uploads', uploadIds} 消息）；
//   2. 当前消息没有图片时，把最近一条带图片的消息的图重新附上（只限最近 6 条、最多 4 张）；
//   3. 当前消息自己带了图时只用当前的，不重复附加；
//   4. 超过 6 条 / 中间夹着无图附件消息时不附。
import { describe, expect, it, vi } from 'vitest';
import {
  EARLIER_IMAGE_MAX,
  EARLIER_IMAGE_WINDOW_MESSAGES,
  resolveChatAttachments,
  type ChatUploadsDeps,
} from './chat-attachments.js';
import { readEarlierImageUploadIds } from './chat-turn-runner.js';
import type { UploadRecord } from './uploads.js';

const image = (id: string): UploadRecord => ({
  id,
  userId: 7,
  name: `${id}.png`,
  size: 12,
  contentType: 'image/png',
  objectKey: `${id}/${id}.png`,
});

/** 只回答 attach 消息查询的假 MySQL：rows 从新到旧（与 ORDER BY id DESC 一致）。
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

describe('readEarlierImageUploadIds：从历史里找最近一条带图片的附件消息', () => {
  it('取最近一条有 uploadIds 的消息（新的在前），并排除当前消息已经带的 id', async () => {
    const mysql = fakeMysql([
      { type: 'uploads', uploadIds: ['b1', 'b2'] },
      { type: 'uploads', uploadIds: ['a1', 'a2'] },
    ]);
    const ids = await readEarlierImageUploadIds(mysql as never, 'c1');
    expect(ids).toEqual(['b1', 'b2']);
    // SQL 只看最近 EARLIER_IMAGE_WINDOW_MESSAGES 条
    expect(mysql.queries[0]!.sql).toContain(`LIMIT ${EARLIER_IMAGE_WINDOW_MESSAGES}`);
    expect(EARLIER_IMAGE_WINDOW_MESSAGES).toBe(6);
  });

  it('最近一条附件消息全是当前消息已有的图 → 没有新图可附加', async () => {
    const mysql = fakeMysql([{ type: 'uploads', uploadIds: ['same'] }]);
    expect(await readEarlierImageUploadIds(mysql as never, 'c1', ['same'])).toEqual([]);
  });

  it('最多取 EARLIER_IMAGE_MAX 张（4 张），更早的不再往里看', async () => {
    const mysql = fakeMysql([{ type: 'uploads', uploadIds: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] }]);
    const ids = await readEarlierImageUploadIds(mysql as never, 'c1');
    expect(ids).toEqual(['h1', 'h2', 'h3', 'h4']);
    expect(EARLIER_IMAGE_MAX).toBe(4);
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

describe('历史图片接力 + 当前消息图片的取舍（端到端到 resolveChatAttachments）', () => {
  function deps(records: UploadRecord[]) {
    const getUrl = vi.fn(async (objectKey: string, disposition: string, name: string, contentType: string) =>
      `https://files.example.test/${objectKey}?sig=${disposition}-${contentType}-${name}`);
    const uploads: ChatUploadsDeps = {
      store: { list: vi.fn(async (userId: number, ids: string[]) => records.filter((r) => r.userId === userId && ids.includes(r.id))) },
      signer: { putUrl: vi.fn(), getUrl },
    };
    return { uploads, getUrl };
  }

  it('历史里有图 + 当前无图 → 附上历史图片，并说明来自前面的消息', async () => {
    const { uploads, getUrl } = deps([image('h1'), image('h2')]);
    const mysql = fakeMysql([{ type: 'uploads', uploadIds: ['h1', 'h2'] }]);
    const earlier = await readEarlierImageUploadIds(mysql as never, 'c1', []);
    const out = await resolveChatAttachments({ uploads, userId: 7, uploadIds: [], earlierImageUploadIds: earlier });
    expect(out.imageCount).toBe(2);
    expect(getUrl).toHaveBeenCalledTimes(2);
    expect(out.note).toContain('来自前面消息');
  });

  it('当前有图 → 不附历史图片（只签当前这一张）', async () => {
    const { uploads, getUrl } = deps([image('h1'), image('h2'), image('now')]);
    // runner 里的调用方式：当前有图时干脆不查历史
    const earlier = (['now'].length === 0) ? await readEarlierImageUploadIds(fakeMysql([]) as never, 'c1', ['now']) : [];
    const out = await resolveChatAttachments({ uploads, userId: 7, uploadIds: ['now'], earlierImageUploadIds: earlier });
    expect(out.imageCount).toBe(1);
    expect(getUrl).toHaveBeenCalledTimes(1);
    expect(getUrl).toHaveBeenCalledWith('now/now.png', 'inline', 'now.png', 'image/png');
  });

  it('超过窗口（最近 6 条里没有带图的附件消息）→ 不附', async () => {
    // 模拟：最近 6 条消息都是纯文字，附件消息在更早的位置，SQL 返回空
    const mysql = fakeMysql([]);
    const earlier = await readEarlierImageUploadIds(mysql as never, 'c1', []);
    expect(earlier).toEqual([]);
    const { uploads, getUrl } = deps([]);
    const out = await resolveChatAttachments({ uploads, userId: 7, uploadIds: [], earlierImageUploadIds: earlier });
    expect(out.imageCount).toBe(0);
    expect(getUrl).not.toHaveBeenCalled();
    expect(out.note).toBeNull();
  });
});
