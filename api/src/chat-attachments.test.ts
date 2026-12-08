// 聊天视觉输入的单测（2026-12）：uploadIds → uploads 表 → 预签名 GET → image_url 数据。
// 纯逻辑：不碰 MySQL / S3 / 网络（store 与 signer 都是替身）。
import { describe, expect, it, vi } from 'vitest';
import { CHAT_MAX_IMAGES, resolveChatAttachments, type ChatUploadsDeps } from './chat-attachments.js';
import type { UploadRecord } from './uploads.js';

function record(over: Partial<UploadRecord> & { id: string }): UploadRecord {
  return {
    userId: 7,
    name: `${over.id}.png`,
    size: 12,
    contentType: 'image/png',
    objectKey: `${over.id}/image.png`,
    ...over,
  };
}

function fakeDeps(records: UploadRecord[], opts: { failSign?: string[] } = {}) {
  const list = vi.fn(async (userId: number, ids: string[]) =>
    records.filter((record) => record.userId === userId && ids.includes(record.id)),
  );
  const getUrl = vi.fn(async (objectKey: string, disposition: 'inline' | 'attachment', name: string, contentType: string) => {
    if (opts.failSign?.includes(objectKey)) throw new Error('sign failed');
    return `https://files.example.test/uploads/${objectKey}?sig=${disposition}-${contentType}-${name}`;
  });
  const deps: ChatUploadsDeps = { store: { list }, signer: { putUrl: vi.fn(), getUrl } };
  return { deps, list, getUrl };
}

/** 收集日志：断言「不打印预签名 URL」。 */
function fakeLog() {
  const calls: Array<Record<string, unknown>> = [];
  return { log: { info: (obj: Record<string, unknown>) => { calls.push(obj); } } as never, calls };
}

describe('resolveChatAttachments：本人图片签成 image_url', () => {
  it('按 uploadIds 顺序返回预签名 URL，non-image 为 null', async () => {
    const { deps, list, getUrl } = fakeDeps([
      record({ id: 'b', name: 'b.png', objectKey: 'b/b.png' }),
      record({ id: 'a', name: 'a.jpg', contentType: 'image/jpeg', objectKey: 'a/a.jpg' }),
    ]);
    const out = await resolveChatAttachments({ uploads: deps, userId: 7, uploadIds: ['a', 'b'] });
    expect(out.images).toEqual([
      'https://files.example.test/uploads/a/a.jpg?sig=inline-image/jpeg-a.jpg',
      'https://files.example.test/uploads/b/b.png?sig=inline-image/png-b.png',
    ]);
    expect(out.imageCount).toBe(2);
    expect(out.skippedCount).toBe(0);
    expect(out.note).toBeNull();
    expect(list).toHaveBeenCalledWith(7, ['a', 'b']);
    // 必须用 inline + 登记的类型（和消息气泡一致）
    expect(getUrl).toHaveBeenNthCalledWith(1, 'a/a.jpg', 'inline', 'a.jpg', 'image/jpeg');
  });

  it('别人的 / 不存在的 id 静默跳过（按 userId 过滤的 store 已挡住）', async () => {
    const { deps, getUrl } = fakeDeps([
      record({ id: 'mine', objectKey: 'mine/mine.png' }),
      record({ id: 'foreign', userId: 99, objectKey: 'foreign/secret.png' }),
    ]);
    const out = await resolveChatAttachments({ uploads: deps, userId: 7, uploadIds: ['mine', 'foreign', 'missing'] });
    expect(out.images).toHaveLength(1);
    expect(out.images[0]).toContain('mine/mine.png');
    expect(getUrl).toHaveBeenCalledTimes(1);
    expect(out.note).toBeNull(); // 不泄露别人的 id 存不存在
    expect(out.skippedCount).toBe(2);
  });
});

describe('resolveChatAttachments：非图片与不支持的格式', () => {
  it('PDF 不传内容，但写一句说明（不静默丢）', async () => {
    const { deps, getUrl } = fakeDeps([
      record({ id: 'doc', name: '报告.pdf', contentType: 'application/pdf', objectKey: 'doc/报告.pdf' }),
      record({ id: 'img', objectKey: 'img/img.png' }),
    ]);
    const out = await resolveChatAttachments({ uploads: deps, userId: 7, uploadIds: ['doc', 'img'] });
    expect(out.images).toHaveLength(1);
    expect(out.note).toContain('报告.pdf');
    expect(out.note).toContain('只能读取图片');
    expect(getUrl).toHaveBeenCalledTimes(1);
  });

  it('AVIF / BMP 是图片但 provider 不一定认：按格式不支持写说明，不发出去', async () => {
    const { deps, getUrl } = fakeDeps([
      record({ id: 'bmp', name: '旧图.bmp', contentType: 'image/bmp', objectKey: 'bmp/旧图.bmp' }),
    ]);
    const out = await resolveChatAttachments({ uploads: deps, userId: 7, uploadIds: ['bmp'] });
    expect(out.images).toEqual([]);
    expect(out.note).toContain('旧图.bmp');
    expect(out.note).toContain('png');
    expect(getUrl).not.toHaveBeenCalled();
  });
});

describe('resolveChatAttachments：上限与失败降级', () => {
    it(`最多 ${CHAT_MAX_IMAGES} 张；超出时明确告诉模型还有图没提供`, async () => {
    const records = Array.from({ length: CHAT_MAX_IMAGES + 2 }, (_, i) =>
      record({ id: `u${i}`, name: `u${i}.png`, objectKey: `u${i}/u${i}.png` }),
    );
    const { deps } = fakeDeps(records);
    const ids = records.map((record) => record.id);
    const out = await resolveChatAttachments({ uploads: deps, userId: 7, uploadIds: ids });
    expect(out.images).toHaveLength(CHAT_MAX_IMAGES);
    expect(out.note).toContain(`前 ${CHAT_MAX_IMAGES} 张`);
    expect(out.skippedCount).toBe(2);
  });

  it('单张签名失败只跳过那一张，其它图照常提供', async () => {
    const { deps } = fakeDeps(
      [record({ id: 'ok', objectKey: 'ok/ok.png' }), record({ id: 'bad', objectKey: 'bad/bad.png' })],
      { failSign: ['bad/bad.png'] },
    );
    const out = await resolveChatAttachments({ uploads: deps, userId: 7, uploadIds: ['ok', 'bad'] });
    expect(out.images).toHaveLength(1);
    expect(out.note).toContain('读取失败');
    expect(out.skippedCount).toBe(1);
  });

  it('S3 未配置（signer=null）不崩、只走文字', async () => {
    const list = vi.fn(async () => [record({ id: 'a' })]);
    const out = await resolveChatAttachments({
      uploads: { store: { list }, signer: null },
      userId: 7,
      uploadIds: ['a'],
    });
    expect(out).toEqual({
      images: [],
      note: expect.stringContaining('暂时无法读取'),
      imageCount: 0,
      skippedCount: 1,
    });
    // 没配 S3 时连查表都不做（避免无谓的 DB 往返）
    expect(list).not.toHaveBeenCalled();
  });

  it('没有 uploads 依赖（旧调用）同样降级，不抛错', async () => {
    const out = await resolveChatAttachments({ userId: 7, uploadIds: ['a'] });
    expect(out.images).toEqual([]);
    expect(out.note).toContain('无法读取');
  });

  it('没有附件时不查表、不加说明', async () => {
    const { deps, list } = fakeDeps([]);
    expect(await resolveChatAttachments({ uploads: deps, userId: 7, uploadIds: [] })).toEqual({
      images: [],
      note: null,
      imageCount: 0,
      skippedCount: 0,
    });
    expect(list).not.toHaveBeenCalled();
  });
});

describe('resolveChatAttachments：日志里不能出现预签名 URL', () => {
  it('只记张数，不记 URL / 文件名', async () => {
    const { deps } = fakeDeps([
      record({ id: 'a', name: '私密截图.png', objectKey: 'a/a.png' }),
      record({ id: 'doc', name: '合同.pdf', contentType: 'application/pdf', objectKey: 'doc/合同.pdf' }),
    ]);
    const { log, calls } = fakeLog();
    const out = await resolveChatAttachments({ uploads: deps, userId: 7, uploadIds: ['a', 'doc'], log });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ userId: 7, requested: 2, images: 1, skipped: 1 });
    const logged = JSON.stringify(calls);
    expect(logged).not.toContain('https://');
    expect(logged).not.toContain('sig=');
    expect(logged).not.toContain('私密截图');
    expect(out.images[0]).toContain('sig='); // URL 只在返回值里，不进日志
  });
});
