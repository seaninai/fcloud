// 上传封装单测（2026-12）：预签名 + PUT + 批量取 metadata。
// 只 stub fetch，不发真请求；对象存储行为由 api/src/uploads.test.ts 的预签名断言覆盖。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from './api.js';
import { contentTypeForFile, formatBytes, uploadDetails, uploadErrorKey, uploadFile } from './upload.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const png = (name = 'shot.png', size = 8): File =>
  new File([new Uint8Array(size)], name, { type: 'image/png' });

describe('formatBytes', () => {
  it('B / KB / MB，最多一位小数', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(12)).toBe('12 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(512 * 1024)).toBe('512 KB');
    expect(formatBytes(2 * 1024 * 1024)).toBe('2 MB');
    expect(formatBytes(1024 * 1024 * 1024)).toBe('1024 MB');
  });
});

describe('contentTypeForFile', () => {
  it('优先用浏览器给的 MIME；空 MIME 按扩展名补', () => {
    expect(contentTypeForFile({ name: 'a.png', type: 'image/png' })).toBe('image/png');
    expect(contentTypeForFile({ name: 'notes.md', type: '' })).toBe('text/markdown');
    expect(contentTypeForFile({ name: 'report.docx', type: '' }))
      .toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(contentTypeForFile({ name: 'unknown', type: '' })).toBe('application/octet-stream');
  });
});

describe('uploadErrorKey：错误码 → i18n key', () => {
  it('映射到明确的提示，未知码回落通用文案', () => {
    expect(uploadErrorKey(new ApiRequestError('FILE_TOO_LARGE', 'x', 400))).toBe('attach.tooLarge');
    expect(uploadErrorKey(new ApiRequestError('UNSUPPORTED_FILE_TYPE', 'x', 400))).toBe('attach.unsupported');
    expect(uploadErrorKey(new ApiRequestError('UPLOADS_DISABLED', 'x', 503))).toBe('attach.disabled');
    expect(uploadErrorKey(new ApiRequestError('UNAUTHORIZED', 'x', 401))).toBe('attach.unauthorized');
    expect(uploadErrorKey(new ApiRequestError('NETWORK', 'x', 0))).toBe('attach.networkFailed');
    expect(uploadErrorKey(new ApiRequestError('SOMETHING', 'x', 500))).toBe('attach.uploadFailed');
    expect(uploadErrorKey(new Error('boom'))).toBe('attach.uploadFailed');
  });
});

describe('uploadFile：先拿预签名，再用 PUT 直传', () => {
  it('PUT 指向 putUrl、带正确 Content-Type、不带 Cookie；返回 uploadId', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      if (calls.length === 1) {
        return jsonResponse(201, {
          uploadId: 'u1', putUrl: 'https://files.example.invalid/put/u1/shot.png',
          expiresIn: 900, name: 'shot.png', size: 8, contentType: 'image/png',
        });
      }
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchStub);

    const file = png();
    const uploaded = await uploadFile(file);
    expect(uploaded).toEqual({ uploadId: 'u1', name: 'shot.png', size: 8, contentType: 'image/png' });
    expect(calls).toHaveLength(2);

    const presign = calls[0]!;
    expect(presign.url).toBe('/api/uploads');
    expect(presign.init?.method).toBe('POST');
    expect(JSON.parse(String(presign.init?.body))).toEqual({ filename: 'shot.png', size: 8, contentType: 'image/png' });

    const put = calls[1]!;
    expect(put.url).toBe('https://files.example.invalid/put/u1/shot.png');
    expect(put.init?.method).toBe('PUT');
    expect(put.init?.body).toBe(file);
    expect(put.init?.credentials).toBe('omit');
    expect((put.init?.headers as Record<string, string>)?.['content-type']).toBe('image/png');
  });

  it('预签名失败（400）→ 把 ApiRequestError 抛给调用方（不会伪造成功）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(400, { error: { code: 'UNSUPPORTED_FILE_TYPE', message: '不支持' } })));
    const error = await uploadFile(new File(['x'], 'logo.svg', { type: 'image/svg+xml' })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).code).toBe('UNSUPPORTED_FILE_TYPE');
  });

  it('PUT 被拒（403）→ UPLOAD_REJECTED，错误信息带状态码', async () => {
    let call = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      call += 1;
      return call === 1
        ? jsonResponse(201, { uploadId: 'u1', putUrl: 'https://x.invalid/put', expiresIn: 900, name: 'a.png', size: 1, contentType: 'image/png' })
        : new Response('denied', { status: 403 });
    }));
    const error = await uploadFile(png('a.png', 1)).catch((e: unknown) => e);
    expect((error as ApiRequestError).code).toBe('UPLOAD_REJECTED');
    expect((error as Error).message).toContain('403');
  });

  it('PUT 网络层失败 → UPLOAD_FAILED（不是当成成功）', async () => {
    let call = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return jsonResponse(201, { uploadId: 'u1', putUrl: 'https://x.invalid/put', expiresIn: 900, name: 'a.png', size: 1, contentType: 'image/png' });
      }
      throw new TypeError('Failed to fetch');
    }));
    const error = await uploadFile(png('a.png', 1)).catch((e: unknown) => e);
    expect((error as ApiRequestError).code).toBe('UPLOAD_FAILED');
  });
});

describe('uploadDetails：批量取 metadata', () => {
  it('一次请求查所有 id（最多 50 个），返回带 url / downloadUrl 的列表', async () => {
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('/api/uploads?ids=a1,b2');
      return jsonResponse(200, { uploads: [
        { uploadId: 'a1', name: '截图.png', size: 100, contentType: 'image/png', url: 'https://s3.invalid/a1', downloadUrl: 'https://s3.invalid/a1?dl' },
        { uploadId: 'b2', name: 'notes.md', size: 20, contentType: 'text/markdown', url: 'https://s3.invalid/b2', downloadUrl: 'https://s3.invalid/b2?dl' },
      ] });
    });
    vi.stubGlobal('fetch', fetchStub);
    const list = await uploadDetails(['a1', 'b2']);
    expect(list).toHaveLength(2);
    expect(list[1]).toMatchObject({ uploadId: 'b2', name: 'notes.md', size: 20, contentType: 'text/markdown' });
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it('超过 50 个自动分批，避免长会话附件一次 400', async () => {
    const calls: string[][] = [];
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://local.invalid');
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
      calls.push(ids);
      return jsonResponse(200, { uploads: ids.map((id) => ({ uploadId: id, name: `${id}.png`, size: 1, contentType: 'image/png', url: `https://s3.invalid/${id}` })) });
    });
    vi.stubGlobal('fetch', fetchStub);
    const ids = Array.from({ length: 51 }, (_, index) => `u${index + 1}`);
    const list = await uploadDetails([...ids, 'u1']);
    expect(calls.map((call) => call.length)).toEqual([50, 1]);
    expect(list).toHaveLength(51);
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it('没有 id 时不发请求', async () => {
    const fetchStub = vi.fn();
    vi.stubGlobal('fetch', fetchStub);
    expect(await uploadDetails([])).toEqual([]);
    expect(fetchStub).not.toHaveBeenCalled();
  });
});
