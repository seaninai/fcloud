// 上传接口单测（2026-12）：不连 MySQL / 对象存储。
//
// 覆盖：
//   - 参数校验（文件名清洗、50MB 上限、类型白名单、扩展名兜底）
//   - 预签名参数（真实 getSignedUrl，离线计算：bucket / key / 有效期 / 下载头）
//   - 路由行为（401、201 返回形状、503 未配置、查询只给本人 + 非法 id）
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import cookie from '@fastify/cookie';
import type { FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'mysql2/promise';
import { LIMITS } from '@fcloud/shared';
import type { User } from '@fcloud/shared';
import { buildApp } from './app.js';
import {
  UPLOAD_GET_EXPIRES_SECONDS,
  UPLOAD_PUT_EXPIRES_SECONDS,
  contentDisposition,
  contentTypeFromName,
  createUploadSigner,
  normalizeContentType,
  normalizeFilename,
  readUploadIds,
  readUploadInput,
  registerUploadRoutes,
  uploadObjectKey,
  assertUploadsOwned,
} from './uploads.js';
import type { UploadRecord, UploadSigner, UploadStore } from './uploads.js';

const USER: User = { id: 7, email: 'uploader@example.invalid', role: 'user', createdAt: '2026-12-01T00:00:00.000Z' };

const deadMysql = (): Pool => ({ execute: vi.fn().mockRejectedValue(new Error('down')) }) as unknown as Pool;
const deadRedis = (): Redis => ({ get: vi.fn().mockRejectedValue(new Error('down')) }) as unknown as Redis;

function fakeStore(records: UploadRecord[] = []) {
  const created: UploadRecord[] = [];
  const store = {
    created,
    create: vi.fn(async (record: UploadRecord) => { created.push(record); }),
    list: vi.fn(async (userId: number, ids: string[]) =>
      records.filter((record) => record.userId === userId && ids.includes(record.id)),
    ),
  } satisfies UploadStore & { created: UploadRecord[] };
  return store;
}

function fakeSigner() {
  const calls = { put: [] as Array<{ key: string; contentType: string }>, get: [] as Array<{ key: string; kind: string }> };
  const signer: UploadSigner = {
    putUrl: async (objectKey, contentType) => {
      calls.put.push({ key: objectKey, contentType });
      return `https://files.example.invalid/put/${objectKey}`;
    },
    getUrl: async (objectKey, disposition) => {
      calls.get.push({ key: objectKey, kind: disposition });
      return `https://files.example.invalid/get/${objectKey}?kind=${disposition}`;
    },
  };
  return { signer, calls };
}

/** 用注入的鉴权装一个应用（不碰 Redis / MySQL）。 */
function appWith(options: {
  store?: UploadStore;
  signer?: UploadSigner | null;
  authorize?: (request: FastifyRequest) => Promise<void>;
}) {
  const app = buildApp({ mysql: async () => {}, redis: async () => {}, rabbitmq: async () => {} });
  onTestFinished(() => app.close());
  registerUploadRoutes(app, {
    mysql: deadMysql(),
    redis: deadRedis(),
    store: options.store ?? fakeStore(),
    signer: options.signer === undefined ? fakeSigner().signer : options.signer,
    authorize: options.authorize ?? (async (request) => { request.authUser = USER; }),
  });
  return app;
}

describe('上传参数校验', () => {
  it('文件名只留最后一段，去掉控制字符与非法字符', () => {
    expect(normalizeFilename('../../etc/passwd')).toBe('passwd');
    expect(normalizeFilename('C:\\Windows\\evil.png')).toBe('evil.png');
    expect(normalizeFilename('scr\neen\u0000shot.png')).toBe('scr_een_shot.png');
    expect(normalizeFilename('  "a.png"  ')).toBe('_a.png_');
    // 中文名保留（S3 key 与浏览器都支持 Unicode）
    expect(normalizeFilename('屏幕截图 2026-12-07.png')).toBe('屏幕截图 2026-12-07.png');
    // 只是扩展名的隐藏文件也允许
    expect(normalizeFilename('.env')).toBe('.env');
  });

  it('没有可用文件名 → null', () => {
    for (const bad of [null, undefined, 42, '', '   ', '///', '\\\\']) {
      expect(normalizeFilename(bad)).toBeNull();
    }
  });

  it('超长文件名按 code point 截到 200 字符（不切开 emoji 代理对）', () => {
    const name = `${'a'.repeat(300)}.png`;
    expect(normalizeFilename(name)).toHaveLength(200);
    const withEmoji = `${'a'.repeat(199)}😀tail.png`;
    const result = normalizeFilename(withEmoji);
    expect(Array.from(result ?? '')).toHaveLength(200);
    expect(result?.endsWith('😀')).toBe(true);
    // 不能留下孤立的高/低代理项（合法 emoji 的 code point 在 0x1F600，不在 D800–DFFF）
    expect([...(result ?? '')].every((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0xd800 || code > 0xdfff;
    })).toBe(true);
  });

  it('去掉 bidi / 零宽控制符（防文件名显示顺序伪造）', () => {
    expect(normalizeFilename('invoice\u202egnp.exe')).toBe('invoicegnp.exe');
    expect(normalizeFilename('a\u200bb.png')).toBe('ab.png');
  });

  it('Content-Type：客户端给的白名单类型优先，否则按扩展名推断', () => {
    expect(normalizeContentType('a.png', 'image/png')).toBe('image/png');
    expect(normalizeContentType('a.png', 'image/jpeg')).toBe('image/jpeg');
    // 浏览器常给空串 / octet-stream（.md / .docx），按后缀补
    expect(normalizeContentType('notes.md', '')).toBe('text/markdown');
    expect(normalizeContentType('report.docx', 'application/octet-stream'))
      .toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(contentTypeFromName('photo.JPEG')).toBe('image/jpeg');
    expect(contentTypeFromName('unknown')).toBeNull();
  });

  it('不在白名单的类型直接拒（svg / html 不上传）', () => {
    expect(normalizeContentType('logo.svg', 'image/svg+xml')).toBeNull();
    expect(normalizeContentType('page.html', 'text/html')).toBeNull();
    // 伪装：声明 image/png 但扩展名是 html → 声明白名单内，按声明走（对象存储里仍是私有对象）
    expect(normalizeContentType('page.html', 'image/png')).toBe('image/png');
  });

  it('readUploadInput：正常输入归一化', () => {
    expect(readUploadInput({ filename: '截图.PNG', size: 1024, contentType: 'image/png' }))
      .toEqual({ name: '截图.PNG', size: 1024, contentType: 'image/png' });
    expect(readUploadInput({ filename: 'notes.md', size: 3 }))
      .toEqual({ name: 'notes.md', size: 3, contentType: 'text/markdown' });
  });

  it('readUploadInput：文件名为空 / 大小为 0、负数、小数、超限 → 400', () => {
    const error = (body: unknown): number | undefined => {
      try {
        readUploadInput(body);
        return undefined;
      } catch (e) {
        return (e as { statusCode?: number }).statusCode;
      }
    };
    expect(error({ filename: '', size: 1 })).toBe(400);
    expect(error({ filename: 'a.txt', size: 0 })).toBe(400);
    expect(error({ filename: 'a.txt', size: -1 })).toBe(400);
    expect(error({ filename: 'a.txt', size: 1.5 })).toBe(400);
    expect(error({ filename: 'a.txt', size: '100' })).toBe(400);
    expect(error({ filename: 'a.txt', size: LIMITS.uploadMaxBytes + 1 })).toBe(400);
    expect(error({ filename: 'a.txt', size: LIMITS.uploadMaxBytes })).toBeUndefined();
    expect(error(null)).toBe(400);
  });

  it('readUploadInput：不支持的类型 → 400 UNSUPPORTED_FILE_TYPE', () => {
    try {
      readUploadInput({ filename: 'logo.svg', size: 10, contentType: 'image/svg+xml' });
      expect.unreachable('svg 被接受了');
    } catch (e) {
      expect((e as { code?: string }).code).toBe('UNSUPPORTED_FILE_TYPE');
      expect((e as { statusCode?: number }).statusCode).toBe(400);
    }
  });

  it('对象 key 规则：<uploadId>/<filename>（CONTRACTS §8）', () => {
    expect(uploadObjectKey('01jf3k8m2q7v9w0x4y5z6a7b8c', '屏幕截图.png'))
      .toBe('01jf3k8m2q7v9w0x4y5z6a7b8c/屏幕截图.png');
  });

  it('Content-Disposition：ASCII 兜底 + RFC 5987，中文名不乱码、引号不破头', () => {
    expect(contentDisposition('inline', 'a b.txt')).toBe('inline; filename="a b.txt"; filename*=UTF-8\'\'a%20b.txt');
    expect(contentDisposition('attachment', '截图.png')).toBe(
      `attachment; filename="__.png"; filename*=UTF-8''${encodeURIComponent('截图.png')}`,
    );
    expect(contentDisposition('attachment', 'a"b.txt')).toContain('filename="a\'b.txt"');
  });

  it('readUploadIds：逗号分隔、去重、非法格式 / 超量 → 400', () => {
    expect(readUploadIds({ ids: 'a1,b2,a1' })).toEqual(['a1', 'b2']);
    expect(readUploadIds({})).toEqual([]);
    expect(readUploadIds(undefined)).toEqual([]);
    expect(() => readUploadIds({ ids: '../etc/passwd' })).toThrow(/附件 ID/);
    expect(() => readUploadIds({ ids: Array.from({ length: 51 }, (_, i) => `id${i}`).join(',') }))
      .toThrow(/50 个附件/);
  });
});

describe('预签名（离线计算，不访问对象存储）', () => {
  it('PUT URL 指向 uploads 桶的 <key>，带签名与有效期', async () => {
    const signer = createUploadSigner({
      endpoint: 'http://127.0.0.1:9000',
      publicEndpoint: 'https://files.example.invalid',
      accessKey: 'test-access',
      secretKey: 'test-secret',
      region: 'us-east-1',
    });
    const url = new URL(await signer.putUrl('abc/截图.png', 'image/png', 123));
    expect(url.origin).toBe('https://files.example.invalid');
    expect(url.pathname).toBe('/uploads/abc/%E6%88%AA%E5%9B%BE.png');
    expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy();
    expect(url.searchParams.get('X-Amz-Expires')).toBe(String(UPLOAD_PUT_EXPIRES_SECONDS));
    expect(url.searchParams.has('X-Amz-Credential')).toBe(true);
    // 大小必须签进去，否则「声明 1B、实际传 1GB」挡不住
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain('content-length');
  });

  it('GET URL 带下载头（attachment 时），有效期 1 小时', async () => {
    const signer = createUploadSigner({
      endpoint: 'http://127.0.0.1:9000',
      publicEndpoint: 'http://127.0.0.1:9000',
      accessKey: 'test-access',
      secretKey: 'test-secret',
      region: 'us-east-1',
    });
    const url = new URL(await signer.getUrl('abc/a.txt', 'attachment', 'a.txt', 'text/plain'));
    expect(url.pathname).toBe('/uploads/abc/a.txt');
    expect(url.searchParams.get('X-Amz-Expires')).toBe(String(UPLOAD_GET_EXPIRES_SECONDS));
    expect(url.searchParams.get('response-content-disposition')).toContain('attachment');
    // 非图片强制 octet-stream，避免浏览器按上传者写入的 text/html 渲染
    expect(url.searchParams.get('response-content-type')).toBe('application/octet-stream');
    // 签名参数里有密钥参与，但 URL 本身不能出现 secret
    expect(await signer.getUrl('abc/a.txt', 'inline', 'a.txt', 'text/plain')).not.toContain('test-secret');
  });
});

describe('发消息前的附件归属校验', () => {
  it('不存在的 / 别人的 id 少一个就拒绝，SQL 带 user_id', async () => {
    const execute = vi.fn(async () => [[]]);
    await expect(assertUploadsOwned({ execute } as unknown as Pool, 7, ['a', 'b']))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(execute).toHaveBeenCalledWith(expect.stringContaining('user_id = ?'), [7, 'a', 'b']);
  });

  it('全部属于当前用户时通过', async () => {
    const execute = vi.fn(async () => [[{ id: 'a' }, { id: 'b' }]]);
    await assertUploadsOwned({ execute } as unknown as Pool, 7, ['a', 'b', 'a']);
    expect(execute).toHaveBeenCalledWith(expect.anything(), [7, 'a', 'b']);
  });
});

describe('POST /api/uploads', () => {
  it('未登录 → 401（默认鉴权钩子真的挂在路由上）', async () => {
    const app = buildApp({ mysql: async () => {}, redis: async () => {}, rabbitmq: async () => {} });
    // 真实 server 里 @fastify/cookie 由 registerAuthRoutes 注册；这里单独挂一下，
    // 否则 requireUser 读 request.cookies 会 TypeError（500）。
    await app.register(cookie);
    onTestFinished(() => app.close());
    registerUploadRoutes(app, {
      mysql: deadMysql(),
      redis: deadRedis(),
      store: fakeStore(),
      signer: fakeSigner().signer,
    });
    const res = await app.inject({
      method: 'POST', url: '/api/uploads', payload: { filename: 'a.png', size: 1, contentType: 'image/png' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('201：返回 uploadId / putUrl / name / size / contentType，签名用归一化后的 key 与类型', async () => {
    const store = fakeStore();
    const { signer, calls } = fakeSigner();
    const app = appWith({ store, signer });
    const res = await app.inject({
      method: 'POST', url: '/api/uploads',
      payload: { filename: '截图.PNG', size: 2048, contentType: 'image/png' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ name: '截图.PNG', size: 2048, contentType: 'image/png' });
    expect(body.putUrl).toBe(`https://files.example.invalid/put/${String(body.uploadId)}/截图.PNG`);
    expect(body.expiresIn).toBe(UPLOAD_PUT_EXPIRES_SECONDS);
    expect(String(body.uploadId)).toMatch(/^[0-9a-z]{26}$/);

    // 元数据先落库（id 与返回的一致，user_id 是当前用户）
    expect(store.created).toEqual([{
      id: body.uploadId, userId: USER.id, name: '截图.PNG', size: 2048,
      contentType: 'image/png', objectKey: `${String(body.uploadId)}/截图.PNG`,
    }]);
    expect(calls.put).toEqual([{ key: `${String(body.uploadId)}/截图.PNG`, contentType: 'image/png' }]);
  });

  it('超过 50MB → 400 FILE_TOO_LARGE，且不签 URL、不落库', async () => {
    const store = fakeStore();
    const { signer, calls } = fakeSigner();
    const app = appWith({ store, signer });
    const res = await app.inject({
      method: 'POST', url: '/api/uploads',
      payload: { filename: 'big.bin', size: LIMITS.uploadMaxBytes + 1, contentType: 'application/zip' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'FILE_TOO_LARGE' } });
    expect(store.created).toEqual([]);
    expect(calls.put).toEqual([]);
  });

  it('危险文件名不会拼出路径穿越的 key', async () => {
    const store = fakeStore();
    const { signer, calls } = fakeSigner();
    const app = appWith({ store, signer });
    const res = await app.inject({
      method: 'POST', url: '/api/uploads',
      payload: { filename: '../../evil.png', size: 10, contentType: 'image/png' },
    });
    expect(res.statusCode).toBe(201);
    expect(calls.put[0]!.key).toBe(`${(res.json() as { uploadId: string }).uploadId}/evil.png`);
    expect(calls.put[0]!.key).not.toContain('..');
  });

  it('没配 S3（signer = null）→ 503，不伪造成功', async () => {
    const app = appWith({ store: fakeStore(), signer: null });
    const res = await app.inject({
      method: 'POST', url: '/api/uploads',
      payload: { filename: 'a.png', size: 10, contentType: 'image/png' },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'UPLOADS_DISABLED' } });
  });
});

describe('GET /api/uploads?ids=', () => {
  const owned: UploadRecord[] = [
    { id: 'a1', userId: USER.id, name: '截图.png', size: 100, contentType: 'image/png', objectKey: 'a1/截图.png' },
    { id: 'b2', userId: USER.id, name: 'notes.md', size: 20, contentType: 'text/markdown', objectKey: 'b2/notes.md' },
    { id: 'c3', userId: 99, name: '别人的.png', size: 1, contentType: 'image/png', objectKey: 'c3/别人的.png' },
  ];

  it('返回自己的附件元数据与签名 URL；别人的 id 不返回（不泄露存在性）', async () => {
    const store = fakeStore(owned);
    const { signer, calls } = fakeSigner();
    const app = appWith({ store, signer });
    const res = await app.inject({ url: '/api/uploads?ids=a1,b2,c3' });
    expect(res.statusCode).toBe(200);
    const uploads = (res.json() as { uploads: Array<Record<string, unknown>> }).uploads;
    expect(uploads.map((u) => u.uploadId)).toEqual(['a1', 'b2']);
    expect(uploads[0]).toEqual({
      uploadId: 'a1', name: '截图.png', size: 100, contentType: 'image/png',
      url: 'https://files.example.invalid/get/a1/截图.png?kind=inline',
      downloadUrl: 'https://files.example.invalid/get/a1/截图.png?kind=attachment',
    });
    expect(store.list).toHaveBeenCalledWith(USER.id, ['a1', 'b2', 'c3']);
    expect(calls.get).toHaveLength(4);
  });

  it('没有 ids → 空列表，不查库', async () => {
    const store = fakeStore(owned);
    const app = appWith({ store });
    expect((await app.inject('/api/uploads')).json()).toEqual({ uploads: [] });
    expect(store.list).not.toHaveBeenCalled();
  });

  it('非法 id → 400；超过 50 个 → 400', async () => {
    const app = appWith({});
    expect((await app.inject('/api/uploads?ids=../../etc')).statusCode).toBe(400);
    const many = Array.from({ length: 51 }, (_, i) => `id${i}`).join(',');
    expect((await app.inject(`/api/uploads?ids=${many}`)).statusCode).toBe(400);
  });

  it('没配 S3 → 503', async () => {
    const app = appWith({ signer: null });
    expect((await app.inject('/api/uploads?ids=a1')).statusCode).toBe(503);
  });
});
