import { describe, expect, it, vi } from 'vitest';
import {
  checkUrlTarget,
  decodeEntities,
  htmlToText,
  isPrivateAddress,
  parseBingHtml,
  parseDuckHtml,
  unwrapBingUrl,
  webFetch,
  webSearch,
  type FetchLike,
} from './index.js';

const PUBLIC_LOOKUP = async (): Promise<Array<{ address: string }>> => [{ address: '93.184.216.34' }];

const htmlResponse = (html: string, status = 200, contentType = 'text/html; charset=utf-8'): Response =>
  new Response(html, { status, headers: { 'content-type': contentType } });

describe('SSRF 地址检查', () => {
  it('识别本机 / 内网 / 链路本地 / 元数据地址', () => {
    for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '224.0.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
    expect(isPrivateAddress('not-an-ip')).toBe(true);
  });

  it('只允许 http/https、不能带账号密码，localhost 和内网直接拒绝', async () => {
    expect((await checkUrlTarget('file:///etc/passwd')).ok).toBe(false);
    expect((await checkUrlTarget('https://user:pass@example.com/')).ok).toBe(false);
    expect((await checkUrlTarget('http://localhost:8080/')).ok).toBe(false);
    expect((await checkUrlTarget('http://127.0.0.1/')).ok).toBe(false);
    expect((await checkUrlTarget('http://169.254.169.254/latest/meta-data')).ok).toBe(false);
  });

  it('域名解析到内网（含混合地址）时拒绝，解析失败也拒绝', async () => {
    const privateLookup = async (): Promise<Array<{ address: string }>> => [{ address: '93.184.216.34' }, { address: '10.0.0.1' }];
    expect((await checkUrlTarget('https://evil.example/', { lookup: privateLookup })).ok).toBe(false);
    const failing = async (): Promise<Array<{ address: string }>> => {
      throw Object.assign(new Error('boom'), { code: 'ENOTFOUND' });
    };
    expect((await checkUrlTarget('https://nope.example/', { lookup: failing })).ok).toBe(false);
    expect((await checkUrlTarget('https://example.com/', { lookup: PUBLIC_LOOKUP })).ok).toBe(true);
  });

  it('明确放行的主机可以跳过内网检查', async () => {
    expect((await checkUrlTarget('http://127.0.0.1:3000/', { allowHost: (h) => h === '127.0.0.1' })).ok).toBe(true);
  });
});

describe('HTML → 文本', () => {
  it('提取标题、保留链接 / 列表 / 代码，去掉脚本与导航', () => {
    const { title, text } = htmlToText(`
      <html><head><title>Hello &amp; World</title><script>alert(1)</script></head>
      <body><nav>NAV</nav><main><h1>标题</h1><p>正文 <a href="/docs">文档</a></p>
      <ul><li>一</li><li>二</li></ul><pre>const a = 1;</pre></main><footer>FOOT</footer></body></html>`, 'https://example.com/');
    expect(title).toBe('Hello & World');
    expect(text).toContain('# 标题');
    expect(text).toContain('[文档](https://example.com/docs)');
    expect(text).toContain('- 一');
    expect(text).toContain('```');
    expect(text).not.toContain('alert(1)');
    expect(text).not.toContain('NAV');
    expect(text).not.toContain('FOOT');
  });

  it('解码实体', () => {
    expect(decodeEntities('a &lt; b &amp; c &#x4e00;')).toBe('a < b & c 一');
  });
});

describe('web_fetch', () => {
  it('抓取 HTML 并返回可续读的文本切片', async () => {
    const fetchImpl: FetchLike = vi.fn(async () => htmlResponse('<html><title>Docs</title><body><main><p>' + 'x'.repeat(5000) + '</p></main></body></html>'));
    const result = await webFetch({ url: 'https://example.com/docs', fetchImpl, lookup: PUBLIC_LOOKUP, maxChars: 1000 });
    expect('error' in result).toBe(false);
    if ('error' in result) throw new Error(result.error);
    expect(result.title).toBe('Docs');
    expect(result.status).toBe(200);
    expect(result.finalUrl).toBe('https://example.com/docs');
    expect(result.content).toHaveLength(1000);
    expect(result.nextOffset).toBe(1000);
    expect(result.source).toContain('外部网页内容');
  });

  it('重定向后的目标也要过 SSRF 检查', async () => {
    const fetchImpl: FetchLike = vi.fn(async (url: string) => {
      if (url === 'https://example.com/') return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/admin' } });
      return htmlResponse('<p>secret</p>');
    });
    const result = await webFetch({ url: 'https://example.com/', fetchImpl, lookup: PUBLIC_LOOKUP });
    expect('error' in result && result.error).toContain('内网');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('二进制文件不按文本读', async () => {
    const fetchImpl: FetchLike = vi.fn(async () => new Response('pdf', { headers: { 'content-type': 'application/pdf' } }));
    const result = await webFetch({ url: 'https://example.com/a.pdf', fetchImpl, lookup: PUBLIC_LOOKUP });
    expect('error' in result && result.error).toContain('只读文本网页');
  });

  it('HTTP 错误仍返回内容，但带 warning', async () => {
    const fetchImpl: FetchLike = vi.fn(async () => htmlResponse('<title>Not found</title><p>gone</p>', 404));
    const result = await webFetch({ url: 'https://example.com/missing', fetchImpl, lookup: PUBLIC_LOOKUP });
    if ('error' in result) throw new Error(result.error);
    expect(result.warning).toBe('HTTP 404');
    expect(result.content).toContain('gone');
  });

  it('maxBytes 覆盖默认的 3MB 上限，超出标记 truncated', async () => {
    const fetchImpl: FetchLike = vi.fn(async () => new Response('y'.repeat(200_000), { headers: { 'content-type': 'text/plain' } }));
    const result = await webFetch({ url: 'https://example.com/big', fetchImpl, lookup: PUBLIC_LOOKUP, maxBytes: 64 * 1024 });
    if ('error' in result) throw new Error(result.error);
    expect(result.truncated).toBe(true);
  });

  it('maxRedirects 可以收紧（聊天侧用 3 次）', async () => {
    const fetchImpl: FetchLike = vi.fn(async (url: string) => {
      const hop = Number(new URL(url).searchParams.get('hop') ?? 0);
      return new Response('', { status: 302, headers: { location: `https://example.com/next?hop=${hop + 1}` } });
    });
    const result = await webFetch({ url: 'https://example.com/start', fetchImpl, lookup: PUBLIC_LOOKUP, maxRedirects: 2 });
    expect('error' in result && result.error).toContain('重定向超过 2 次');
  });
});

describe('web_search', () => {
  it('必应结果解析：还原跳转链接、提取标题和摘要', () => {
    const real = Buffer.from('https://developer.mozilla.org/en-US/docs/Web/HTTP').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const html = `<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1${real}">MDN HTTP</a></h2><p>HTTP docs</p></li>`;
    const rows = parseBingHtml(html);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: 'MDN HTTP', url: 'https://developer.mozilla.org/en-US/docs/Web/HTTP', snippet: 'HTTP docs' });
    expect(unwrapBingUrl('https://www.bing.com/ck/a?u=a1' + real)).toBe('https://developer.mozilla.org/en-US/docs/Web/HTTP');
  });

  it('DuckDuckGo 结果解析：还原 uddg 参数', () => {
    const html = `<a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://example.org/a')}">A</a><a class="result__snippet">snip</a>`;
    const rows = parseDuckHtml(html);
    expect(rows[0]).toMatchObject({ title: 'A', url: 'https://example.org/a', snippet: 'snip' });
  });

  it('搜索结果按 allowed / blocked 域名过滤并去重', async () => {
    const html = `<li class="b_algo"><h2><a href="https://a.example.com/1">A</a></h2><p>s1</p></li>
      <li class="b_algo"><h2><a href="https://b.example.com/2">B</a></h2><p>s2</p></li>
      <li class="b_algo"><h2><a href="https://a.example.com/1">A duplicate</a></h2><p>s3</p></li>`;
    const fetchImpl: FetchLike = vi.fn(async () => htmlResponse(html));
    const result = await webSearch({ query: 'test', fetchImpl, allowedDomains: ['example.com'], blockedDomains: ['b.example.com'] });
    if ('error' in result) throw new Error(result.error);
    expect(result.engine).toBe('bing');
    expect(result.results.map((r) => r.url)).toEqual(['https://a.example.com/1']);
  });
});
