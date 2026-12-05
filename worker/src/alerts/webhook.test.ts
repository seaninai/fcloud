import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { buildWebhookBody, platformIssue, sendWebhook, WebhookError, type WebhookTarget } from './webhook.js';

const text = '【fcloud 告警】测试消息：失败 3 / 完成 10（30.0%）。';

function fakeFetch(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): { impl: typeof fetch; calls: Array<{ url: string; init: RequestInit | undefined }> } {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('五种 webhook 请求体', () => {
  it('feishu', () => {
    expect(buildWebhookBody({ kind: 'feishu', url: 'http://127.0.0.1/hook' }, text)).toEqual({
      msg_type: 'text',
      content: { text },
    });
  });

  it('wecom / dingtalk', () => {
    const expected = { msgtype: 'text', text: { content: text } };
    expect(buildWebhookBody({ kind: 'wecom', url: 'http://127.0.0.1/hook' }, text)).toEqual(expected);
    expect(buildWebhookBody({ kind: 'dingtalk', url: 'http://127.0.0.1/hook' }, text)).toEqual(expected);
  });

  it('telegram：chat_id 优先取配置，其次取 URL 的 ?chat_id=', () => {
    expect(
      buildWebhookBody(
        { kind: 'telegram', url: 'http://127.0.0.1/sendMessage?chat_id=from-url', telegramChatId: 'from-config' },
        text,
      ),
    ).toEqual({ chat_id: 'from-config', text });
    expect(
      buildWebhookBody({ kind: 'telegram', url: 'http://127.0.0.1/sendMessage?chat_id=from-url' }, text),
    ).toEqual({ chat_id: 'from-url', text });
  });

  it('telegram 缺 chat_id 时直接失败（不发畸形请求）', () => {
    expect(() => buildWebhookBody({ kind: 'telegram', url: 'http://127.0.0.1/sendMessage' }, text)).toThrow(WebhookError);
  });

  it('generic', () => {
    expect(buildWebhookBody({ kind: 'generic', url: 'http://127.0.0.1/hook' }, text)).toEqual({ text });
  });
});

describe('发送与响应校验', () => {
  it('POST JSON，2xx + 业务码 0 才算成功', async () => {
    const { impl, calls } = fakeFetch(() => json({ code: 0, msg: 'success' }));
    await sendWebhook({ kind: 'feishu', url: 'http://127.0.0.1/hook' }, text, { fetchImpl: impl });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.method).toBe('POST');
    expect(new Headers(calls[0]?.init?.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ msg_type: 'text', content: { text } });
  });

  it('HTTP 500 是明确失败（definitive）', async () => {
    const { impl } = fakeFetch(() => json({}, 500));
    await expect(
      sendWebhook({ kind: 'generic', url: 'http://127.0.0.1/hook' }, text, { fetchImpl: impl }),
    ).rejects.toMatchObject({ definitive: true, status: 500 });
  });

  it('飞书 code 非 0 / 缺 code 都算失败', async () => {
    const { impl } = fakeFetch(() => json({ code: 19021, msg: 'sign match fail' }));
    await expect(
      sendWebhook({ kind: 'feishu', url: 'http://127.0.0.1/hook' }, text, { fetchImpl: impl }),
    ).rejects.toMatchObject({ definitive: true });

    const missing = fakeFetch(() => json({}));
    await expect(
      sendWebhook({ kind: 'feishu', url: 'http://127.0.0.1/hook' }, text, { fetchImpl: missing.impl }),
    ).rejects.toMatchObject({ definitive: true });
  });

  it('飞书旧版 StatusCode 回退路径', () => {
    expect(platformIssue('feishu', { StatusCode: 0, StatusMessage: 'success' })).toBeNull();
    expect(platformIssue('feishu', { StatusCode: 19021, StatusMessage: 'sign match fail' })).toContain('19021');
  });

  it('企微 / 钉钉 errcode 非 0 算失败', () => {
    expect(platformIssue('wecom', { errcode: 19021, errmsg: 'invalid key' })).toContain('errcode=19021');
    expect(platformIssue('dingtalk', { errcode: 310000 })).toContain('errcode=310000');
    expect(platformIssue('wecom', { errcode: 0 })).toBeNull();
    expect(platformIssue('dingtalk', { errcode: 0 })).toBeNull();
  });

  it('telegram ok=false 算失败，ok=true 成功', () => {
    expect(platformIssue('telegram', { ok: false, description: 'chat not found' })).toContain('chat not found');
    expect(platformIssue('telegram', { ok: true })).toBeNull();
  });

  it('generic 只要 2xx（空响应也算成功）', async () => {
    const { impl } = fakeFetch(() => new Response('', { status: 200 }));
    await expect(
      sendWebhook({ kind: 'generic', url: 'http://127.0.0.1/hook' }, text, { fetchImpl: impl }),
    ).resolves.toBeUndefined();
  });

  it('平台返回空响应 / 非 JSON 算失败', async () => {
    const empty = fakeFetch(() => new Response('', { status: 200 }));
    await expect(
      sendWebhook({ kind: 'wecom', url: 'http://127.0.0.1/hook' }, text, { fetchImpl: empty.impl }),
    ).rejects.toMatchObject({ definitive: true });

    const html = fakeFetch(() => new Response('<html>oops</html>', { status: 200 }));
    await expect(
      sendWebhook({ kind: 'dingtalk', url: 'http://127.0.0.1/hook' }, text, { fetchImpl: html.impl }),
    ).rejects.toMatchObject({ definitive: true });
  });

  it('2xx 但读取 body 失败是结果未知（不释放去重窗口）', async () => {
    const broken = {
      ok: true,
      status: 200,
      text: async () => {
        throw new Error('socket hang up');
      },
    } as unknown as Response;
    const { impl } = fakeFetch(() => broken);
    const error = await sendWebhook({ kind: 'wecom', url: 'http://127.0.0.1/hook' }, text, {
      fetchImpl: impl,
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(WebhookError);
    expect((error as WebhookError).definitive).toBe(false);
  });

  it('网络 / 超时是结果未知（definitive=false），错误信息不带 URL', async () => {
    const reject: typeof fetch = (async () => {
      throw new Error('connect ECONNREFUSED http://127.0.0.1:1/hook?token=SECRET');
    }) as typeof fetch;
    const error = await sendWebhook(
      { kind: 'generic', url: 'http://127.0.0.1:1/hook?token=SECRET' },
      text,
      { fetchImpl: reject },
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(WebhookError);
    const webhookError = error as WebhookError;
    expect(webhookError.definitive).toBe(false);
    expect(webhookError.message).not.toContain('SECRET');
    expect(webhookError.message).not.toContain('127.0.0.1');
  });

  it('telegram 实际请求体包含 chat_id', async () => {
    const { impl, calls } = fakeFetch(() => json({ ok: true }));
    await sendWebhook(
      { kind: 'telegram', url: 'http://127.0.0.1/sendMessage', telegramChatId: '42' },
      text,
      { fetchImpl: impl },
    );
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ chat_id: '42', text });
  });
});

describe('本地假 webhook（真 HTTP 回环）：五种格式都能发出', () => {
  const received: Array<{ kind: string; body: string; contentType: string | undefined }> = [];

  const okBody = (kind: string): string => {
    switch (kind) {
      case 'feishu':
        return JSON.stringify({ code: 0, msg: 'success' });
      case 'wecom':
      case 'dingtalk':
        return JSON.stringify({ errcode: 0, errmsg: 'ok' });
      case 'telegram':
        return JSON.stringify({ ok: true });
      default:
        return 'ok';
    }
  };

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      const kind = (req.url ?? '/').replace(/^\//, '').split('?')[0] ?? 'generic';
      received.push({ kind, body, contentType: req.headers['content-type'] });
      console.log(`[fake-webhook] ${kind} ${body}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(okBody(kind));
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('依次发送 feishu / wecom / dingtalk / telegram / generic，全部收到', async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const targets: WebhookTarget[] = [
      { kind: 'feishu', url: `${base}/feishu` },
      { kind: 'wecom', url: `${base}/wecom` },
      { kind: 'dingtalk', url: `${base}/dingtalk` },
      { kind: 'telegram', url: `${base}/telegram`, telegramChatId: '42' },
      { kind: 'generic', url: `${base}/generic` },
    ];
    for (const target of targets) await sendWebhook(target, text, { timeoutMs: 5_000 });

    expect(received.map((item) => item.kind)).toEqual(['feishu', 'wecom', 'dingtalk', 'telegram', 'generic']);
    expect(received.every((item) => item.contentType === 'application/json')).toBe(true);

    const byKind = new Map(received.map((item) => [item.kind, JSON.parse(item.body)]));
    expect(byKind.get('feishu')).toEqual({ msg_type: 'text', content: { text } });
    expect(byKind.get('wecom')).toEqual({ msgtype: 'text', text: { content: text } });
    expect(byKind.get('dingtalk')).toEqual({ msgtype: 'text', text: { content: text } });
    expect(byKind.get('telegram')).toEqual({ chat_id: '42', text });
    expect(byKind.get('generic')).toEqual({ text });
  });
});
