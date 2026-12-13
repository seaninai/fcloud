import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  checkUrlTarget,
  decodeEntities,
  htmlToText,
  isNewsQuery,
  isPrivateAddress,
  normalizeNewsQuery,
  parseBingHtml,
  parseDuckHtml,
  parseSoNewsHtml,
  parseSoWebHtml,
  queryTopicTerms,
  resultCoversQuery,
  resultMentionsQuery,
  stripSearchOperators,
  unwrapBingUrl,
  webFetch,
  webSearch,
  type FetchLike,
} from './index.js';

const PUBLIC_LOOKUP = async (): Promise<Array<{ address: string }>> => [{ address: '93.184.216.34' }];
const fixture = (name: string): string => readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8');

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

  it('360 资讯解析：真实页面 fixture（标题 / 文章 URL / 来源 / 时间）', () => {
    const rows = parseSoNewsHtml(fixture('so-news-real.html'));
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows[0]).toMatchObject({
      title: '比特币"二哥"紧急抛售,AI巨头或将暂停密码学研究',
      url: 'https://finance.sina.com.cn/stock/roll/2026-12-07/doc-inkcifnn6598929.shtml',
      source: '新浪财经',
      date: '2小时前',
    });
    expect(rows.some((r) => r.title.includes('Anthropic') && r.title.includes('密码学'))).toBe(true);
    expect(rows.every((r) => r.url.startsWith('https://') && !r.url.includes('so.com'))).toBe(true);
  });

  it('360 网页解析：真实页面 fixture（data-mdurl 直接给站外地址）', () => {
    const rows = parseSoWebHtml(fixture('so-web-real.html'));
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows[0]).toMatchObject({
      title: 'Post-quantum Cryptography - Microsoft Research: Downloads',
      url: 'https://www.microsoft.com/en-us/research/project/post-quantum-cryptography/downloads/',
    });
    expect(rows[1]).toMatchObject({ url: 'https://arxiv.org/html/2610.38054v1', date: '2024年5月22日' });
    expect(rows.every((r) => !r.url.includes('so.com'))).toBe(true);
  });

  it('360 解析：单引号 / 属性顺序 / 协议相对 URL 都能处理', () => {
    const news = [
      `<li data-url='//news.example/a' class='full-txt res-list group' data-from="news">`,
      `<a href='//news.example/a'><h3 class='g-title'>Anthropic 密码学</h3>`,
      `<p class='g-linkinfo'><cite class='sitename'>示例</cite><span class='time'>1小时前</span></p></a></li>`,
    ].join('');
    expect(parseSoNewsHtml(news)[0]).toMatchObject({
      title: 'Anthropic 密码学',
      url: 'https://news.example/a',
      source: '示例',
      date: '1小时前',
    });

    const web = `<h3 class='res-title'><a target='_blank' data-mdurl='//example.com/doc' href='https://www.so.com/link?m=x'>Example <em>Doc</em></a></h3>`;
    expect(parseSoWebHtml(web)[0]).toMatchObject({ title: 'Example Doc', url: 'https://example.com/doc' });
  });

  it('360 解析：data-url/data-mdurl 缺失、空值、相对地址、站内地址都返回 0 条', () => {
    expect(parseSoNewsHtml('<li class="full-txt res-list group" data-from="news"><h3>无 URL</h3></li>')).toEqual([]);
    expect(parseSoNewsHtml('<li class="full-txt res-list group" data-url="" data-from="news"><h3>空 URL</h3></li>')).toEqual([]);
    expect(parseSoNewsHtml('<li class="full-txt res-list group" data-url="/s?q=x" data-from="news"><h3>相对 URL</h3></li>')).toEqual([]);
    expect(parseSoNewsHtml('<li class="full-txt res-list group" data-url="https://news.so.com/s?q=x" data-from="news"><h3>站内 URL</h3></li>')).toEqual([]);

    expect(parseSoWebHtml('<h3 class="res-title"><a>无 URL</a></h3>')).toEqual([]);
    expect(parseSoWebHtml('<h3 class="res-title"><a data-mdurl="">空 mdurl</a></h3>')).toEqual([]);
    expect(parseSoWebHtml('<h3 class="res-title"><a data-mdurl="/s?q=x" href="https://example.com/a">相对</a></h3>')).toEqual([]);
    expect(
      parseSoWebHtml('<h3 class="res-title"><a data-mdurl="https://www.so.com/s?q=x">站内</a></h3>'),
    ).toEqual([]);
    // data-mdurl 为空时回退到站外 href
    expect(
      parseSoWebHtml('<h3 class="res-title"><a data-mdurl="" href="https://example.com/a">回退 href</a></h3>')[0]?.url,
    ).toBe('https://example.com/a');
  });

  it('query 主题词：剥离搜索运算符，英文按 token 而不是子串', () => {
    expect(stripSearchOperators('site:anthropic.com filetype:pdf intitle:"cryptography" -bitcoin OR anthropic')).toBe('cryptography anthropic');
    expect(queryTopicTerms('site:anthropic.com cryptography')).toEqual(['cryptography']);

    expect(isNewsQuery('Anthropic 破解密码学最近的事情')).toBe(true);
    expect(isNewsQuery('Anthropic post-quantum cryptography')).toBe(false);

    const entityOnly = [{ title: 'Home \\ Anthropic', url: 'https://www.anthropic.com/', snippet: 'Anthropic is an AI safety company' }];
    expect(resultCoversQuery('Anthropic 破解密码学最近的事情', entityOnly)).toBe(false);
    const onTopic = [{ title: 'Anthropic 重大密码学突破', url: 'https://x', snippet: '破解 ML-KEM 后量子密码' }];
    expect(resultCoversQuery('Anthropic 破解密码学最近的事情', onTopic)).toBe(true);

    // site: 是运算符，不是主题词：正常站内结果不能被误杀
    const siteRows = [{ title: 'Post-quantum Cryptography - Anthropic', url: 'https://www.anthropic.com/research', snippet: 'cryptography research' }];
    expect(resultCoversQuery('site:anthropic.com cryptography', siteRows)).toBe(true);

    // 英文缩写不能按子串命中
    expect(resultCoversQuery('ai', [{ title: 'said', url: 'https://x', snippet: 'said' }])).toBe(false);
    expect(resultCoversQuery('go', [{ title: 'google', url: 'https://x', snippet: 'google' }])).toBe(false);
    expect(resultMentionsQuery('ai', [{ title: 'said', url: 'https://x', snippet: 'said' }])).toBe(false);
    // 中文仍按子串命中（密码 命中 密码学）
    expect(resultMentionsQuery('Anthropic 密码', [{ title: 'Anthropic 密码学突破', url: 'https://x', snippet: '' }])).toBe(true);

    // 复合词/缩写：post quantum 对 Post-quantum；nextjs 对 Next.js；nodejs 对 Node.js
    const webRows = parseSoWebHtml(fixture('so-web-real.html'));
    expect(resultCoversQuery('post quantum', webRows)).toBe(true);
    expect(resultCoversQuery('post-quantum', webRows)).toBe(true);
    expect(resultCoversQuery('nextjs', [{ title: 'Next.js Guide', url: 'https://x', snippet: '' }])).toBe(true);
    expect(resultCoversQuery('nodejs', [{ title: 'Node.js Docs', url: 'https://x', snippet: '' }])).toBe(true);

    // OR / NOT 语义
    const anthropic = [{ title: 'Anthropic 发布新模型', url: 'https://x', snippet: '' }];
    expect(resultCoversQuery('Anthropic OR OpenAI', anthropic)).toBe(true);
    expect(resultCoversQuery('Anthropic NOT OpenAI', anthropic)).toBe(true);
    expect(queryTopicTerms('Anthropic NOT OpenAI')).toEqual(['anthropic']);
    expect(resultCoversQuery('Anthropic OR OpenAI', [{ title: '无关内容', url: 'https://x', snippet: '' }])).toBe(false);

    // 纯年份 / 单字 query 没有主题词，不触发换后端
    expect(queryTopicTerms('2026')).toEqual([]);
    expect(resultCoversQuery('2026', entityOnly)).toBe(true);
    expect(queryTopicTerms('好')).toEqual([]);
    expect(resultCoversQuery('好', entityOnly)).toBe(true);
  });

  it('新闻 query 去掉最近/news/年份等填充词后再试一次', () => {
    expect(normalizeNewsQuery('Anthropic cryptography research news 2026')).toBe('Anthropic cryptography');
    expect(normalizeNewsQuery('Anthropic 破解密码学最近的事情')).toBe('Anthropic 破解密码学');
  });

  it('Bing 只返回实体主页时回退 360 资讯', async () => {
    const bingHtml = `<li class="b_algo"><h2><a href="https://www.anthropic.com/">Home \\ Anthropic</a></h2><p>Anthropic is an AI safety company</p></li>`;
    const newsHtml = `
      <li class="full-txt res-list group" data-url="https://news.example/a"><h3>Anthropic 破解密码学突破</h3><cite class="sitename">甲</cite><span class="time">1小时前</span></li>
      <li class="full-txt res-list group" data-url="https://news.example/b"><h3>密码学新进展</h3><cite class="sitename">乙</cite><span class="time">3小时前</span></li>
      <li class="full-txt res-list group" data-url="https://news.example/c"><h3>Anthropic 密码研究</h3><cite class="sitename">丙</cite><span class="time">5小时前</span></li>`;
    const fetchImpl: FetchLike = vi.fn(async (url: string) => {
      if (url.includes('news.so.com')) return htmlResponse(newsHtml);
      if (url.includes('so.com')) return htmlResponse('');
      if (url.includes('bing.com')) return htmlResponse(bingHtml);
      return htmlResponse('');
    });
    const result = await webSearch({ query: 'Anthropic 破解密码学最近的事情', count: 5, fetchImpl, thirdPartyFallback: true });
    if ('error' in result) throw new Error(result.error);
    expect(result.engine).toBe('360-news');
    expect(result.results.map((r) => r.url)).toEqual([
      'https://news.example/a',
      'https://news.example/b',
      'https://news.example/c',
    ]);
    expect(result.note).toContain('bing');
  });

  it('360 资讯整句 0 条时用去掉填充词的 query 重试', async () => {
    const bingHtml = `<li class="b_algo"><h2><a href="https://www.anthropic.com/">Home \\ Anthropic</a></h2><p>Anthropic is an AI safety company</p></li>`;
    const newsHtml = `
      <li class="full-txt res-list group" data-url="https://news.example/a"><h3>Anthropic cryptography news</h3><cite class="sitename">甲</cite><span class="time">1小时前</span></li>
      <li class="full-txt res-list group" data-url="https://news.example/b"><h3>Anthropic cryptography research</h3><cite class="sitename">乙</cite><span class="time">2小时前</span></li>
      <li class="full-txt res-list group" data-url="https://news.example/c"><h3>Anthropic cryptography update</h3><cite class="sitename">丙</cite><span class="time">3小时前</span></li>`;
    const calls: string[] = [];
    const fetchImpl: FetchLike = vi.fn(async (url: string) => {
      calls.push(url);
      if (url.includes('news.so.com')) {
        const q = new URL(url).searchParams.get('q') ?? '';
        return htmlResponse(q.includes('research') ? '' : newsHtml);
      }
      if (url.includes('bing.com')) return htmlResponse(bingHtml);
      return htmlResponse('');
    });
    const result = await webSearch({ query: 'Anthropic cryptography research news 2026', count: 5, fetchImpl, thirdPartyFallback: true });
    if ('error' in result) throw new Error(result.error);
    expect(result.engine).toBe('360-news');
    expect(result.query).toBe('Anthropic cryptography research news 2026');
    expect(calls.some((u) => u.includes('news.so.com') && decodeURIComponent(u).includes('research'))).toBe(true);
    expect(calls.some((u) => u.includes('news.so.com') && !decodeURIComponent(u).includes('research'))).toBe(true);
  });

  it('thirdPartyFallback 默认关闭：不请求任何 360 后端', async () => {
    const calls: string[] = [];
    const bingHtml = `<li class="b_algo"><h2><a href="https://www.anthropic.com/">Home \\ Anthropic</a></h2><p>Anthropic is an AI safety company</p></li>`;
    const fetchImpl: FetchLike = vi.fn(async (url: string) => {
      calls.push(url);
      if (url.includes('bing.com')) return htmlResponse(bingHtml);
      return htmlResponse('');
    });
    const result = await webSearch({ query: 'Anthropic 破解密码学最近的事情', count: 5, fetchImpl });
    expect('error' in result).toBe(false);
    if ('error' in result) throw new Error(result.error);
    expect(result.engine).toBe('bing');
    expect(calls.some((u) => u.includes('so.com'))).toBe(false);
  });

  it('Bing 切题时不再请求兜底后端', async () => {
    const bingHtml = `
      <li class="b_algo"><h2><a href="https://example.com/docs">Example docs</a></h2><p>Example docs snippet</p></li>
      <li class="b_algo"><h2><a href="https://example.com/guide">Example guide</a></h2><p>Example guide snippet</p></li>
      <li class="b_algo"><h2><a href="https://example.com/api">Example API</a></h2><p>Example API snippet</p></li>`;
    const fetchImpl: FetchLike = vi.fn(async () => htmlResponse(bingHtml));
    const result = await webSearch({ query: 'example docs', count: 5, fetchImpl });
    if ('error' in result) throw new Error(result.error);
    expect(result.engine).toBe('bing');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('allowedDomains 与 site: 取交集，不并集放行', async () => {
    const bingHtml = `
      <li class="b_algo"><h2><a href="https://docs.anthropic.com/docs">docs</a></h2><p>docs</p></li>
      <li class="b_algo"><h2><a href="https://www.anthropic.com/docs">www</a></h2><p>docs</p></li>
      <li class="b_algo"><h2><a href="https://openai.com/docs">other</a></h2><p>docs</p></li>`;
    const fetchImpl: FetchLike = vi.fn(async () => htmlResponse(bingHtml));
    const result = await webSearch({
      query: 'site:docs.anthropic.com docs',
      allowedDomains: ['anthropic.com'],
      fetchImpl,
      thirdPartyFallback: false,
    });
    if ('error' in result) throw new Error(result.error);
    expect(result.results.map((r) => r.url)).toEqual(['https://docs.anthropic.com/docs']);
  });

  it('allowedDomains 与 site: 不相交时不返回任何结果', async () => {
    const bingHtml = `<li class="b_algo"><h2><a href="https://openai.com/docs">other</a></h2><p>docs</p></li>`;
    const fetchImpl: FetchLike = vi.fn(async () => htmlResponse(bingHtml));
    const result = await webSearch({
      query: 'site:openai.com docs',
      allowedDomains: ['anthropic.com'],
      fetchImpl,
      thirdPartyFallback: false,
    });
    expect('error' in result && result.error).toContain('搜索失败');
  });

  it('query 里的 site: 拆成域名过滤，站外结果不返回', async () => {
    const bingHtml = `<li class="b_algo"><h2><a href="https://pypi.org/project/cryptography/">cryptography</a></h2><p>python package</p></li>`;
    const fetchImpl: FetchLike = vi.fn(async () => htmlResponse(bingHtml));
    const result = await webSearch({ query: 'site:anthropic.com cryptography', fetchImpl, thirdPartyFallback: false });
    expect('error' in result && result.error).toContain('搜索失败');
  });

  it('-site: 是排除项，不会被反转成白名单', async () => {
    const bingHtml = `
      <li class="b_algo"><h2><a href="https://evil.com/anthropic">Anthropic evil</a></h2><p>Anthropic</p></li>
      <li class="b_algo"><h2><a href="https://good.com/anthropic">Anthropic good</a></h2><p>Anthropic</p></li>`;
    const fetchImpl: FetchLike = vi.fn(async () => htmlResponse(bingHtml));
    const result = await webSearch({ query: 'Anthropic -site:evil.com', fetchImpl, thirdPartyFallback: false });
    if ('error' in result) throw new Error(result.error);
    expect(result.results.map((r) => r.url)).toEqual(['https://good.com/anthropic']);
  });

  it('site:"a.com" 支持引号；多个 site OR 取并集；IDN site 明确忽略', async () => {
    const quotedBing = `
      <li class="b_algo"><h2><a href="https://a.com/docs">docs a</a></h2><p>docs</p></li>
      <li class="b_algo"><h2><a href="https://b.com/docs">docs b</a></h2><p>docs</p></li>`;
    const fetchImpl: FetchLike = vi.fn(async () => htmlResponse(quotedBing));
    const quoted = await webSearch({ query: 'site:"a.com" docs', fetchImpl, thirdPartyFallback: false });
    if ('error' in quoted) throw new Error(quoted.error);
    expect(quoted.results.map((r) => r.url)).toEqual(['https://a.com/docs']);

    const multi = await webSearch({ query: 'site:a.com OR site:b.com docs', fetchImpl, thirdPartyFallback: false });
    if ('error' in multi) throw new Error(multi.error);
    expect(multi.results.map((r) => r.url).sort()).toEqual(['https://a.com/docs', 'https://b.com/docs']);

    // IDN site 不支持：移除运算符但不当白名单，普通结果仍然返回。
    const idn = await webSearch({ query: 'site:例子.com docs', fetchImpl, thirdPartyFallback: false });
    if ('error' in idn) throw new Error(idn.error);
    expect(idn.results.map((r) => r.url)).toContain('https://a.com/docs');
  });

  it('全部后端都没有结果时返回错误', async () => {
    const fetchImpl: FetchLike = vi.fn(async () => htmlResponse(''));
    const result = await webSearch({ query: 'nothing here', fetchImpl });
    expect('error' in result && result.error).toContain('搜索失败');
  });

  it('只有不相关的结果时，note 指引改用 web_fetch 查官网', async () => {
    const bingHtml = '<li class="b_algo"><h2><a href="https://example.com/">Example homepage</a></h2><p>Company details</p></li>';
    const fetchImpl: FetchLike = vi.fn(async (url: string) => htmlResponse(url.includes('bing.com') ? bingHtml : ''));
    const result = await webSearch({ query: 'Example spectroscopy calibration', fetchImpl, thirdPartyFallback: false });
    if ('error' in result) throw new Error(result.error);
    expect(result.results.map((row) => row.title)).toEqual(['Example homepage']);
    expect(result.note).toContain('web_fetch');
    expect(result.note).toContain('官网');
  });

  it('总超时到期返回已收集的 best + 超时 note，不返回 cancelled', async () => {
    vi.useFakeTimers();
    try {
      const bingHtml = `<li class="b_algo"><h2><a href="https://www.anthropic.com/">Home \\ Anthropic</a></h2><p>Anthropic is an AI safety company</p></li>`;
      // 故意不响应 AbortSignal：deadline 必须靠 getText 的 race guard 收尾。
      const never: FetchLike = () => new Promise<Response>(() => {});
      const fetchImpl: FetchLike = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('bing.com')) return htmlResponse(bingHtml);
        return never(url, init);
      });
      const pending = webSearch({ query: 'Anthropic 破解密码学最近的事情', count: 5, timeoutMs: 1000, totalTimeoutMs: 1000, fetchImpl });
      await vi.advanceTimersByTimeAsync(1200);
      const result = await pending;
      expect('error' in result).toBe(false);
      if ('error' in result) throw new Error(result.error);
      expect(result.engine).toBe('bing');
      expect(result.note).toContain('搜索总超时');
    } finally {
      vi.useRealTimers();
    }
  });

  it('最后一个后端的超时比 Date.now() 早 2ms 触发，仍然算总超时（CI 偶发失败的根因）', async () => {
    let now = 1_000_000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const bingHtml = '<li class="b_algo"><h2><a href="https://example.com/alpha">alpha only</a></h2><p>alpha data</p></li>';
      const fetchImpl: FetchLike = vi.fn(async (url: string) => {
        if (url.includes('bing.com')) return htmlResponse(bingHtml);
        // 兜底后端：时钟走到 deadline 前 2ms 时它的超时就触发了
        now += 98;
        throw new Error('timeout');
      });
      const result = await webSearch({ query: 'alpha beta gamma', count: 1, timeoutMs: 1000, totalTimeoutMs: 100, fetchImpl, thirdPartyFallback: false });
      if ('error' in result) throw new Error(result.error);
      expect(result.results[0]?.url).toBe('https://example.com/alpha');
      expect(result.note).toContain('搜索总超时');
    } finally {
      spy.mockRestore();
    }
  });

  it('重试串行执行，且内部 deadline 不冒充用户取消', async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      // 故意不响应 AbortSignal：deadline 必须靠 getText 的 race guard 收尾。
      const never: FetchLike = () => new Promise<Response>(() => {});
      const fetchImpl: FetchLike = vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(url);
        if (url.includes('bing.com')) {
          return calls.filter((u) => u.includes('bing.com')).length === 1 ? htmlResponse('') : never(url, init);
        }
        return never(url, init);
      });
      const pending = webSearch({ query: 'nothing here', timeoutMs: 1000, totalTimeoutMs: 1000, fetchImpl, thirdPartyFallback: false });
      await vi.advanceTimersByTimeAsync(1400);
      const result = await pending;
      expect('error' in result).toBe(true);
      if (!('error' in result)) throw new Error('expected error');
      expect(result.cancelled).toBeUndefined();
      expect(result.error).toContain('搜索总超时');
      expect(calls.filter((u) => u.includes('bing.com')).length).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('外部 signal 在重试 sleep 窗口 abort 时立即返回 cancelled', async () => {
    vi.useFakeTimers();
    try {
      const ctl = new AbortController();
      const fetchImpl: FetchLike = vi.fn(async (url: string) => {
        if (url.includes('bing.com')) return htmlResponse('');
        return new Promise<Response>(() => {});
      });
      const pending = webSearch({ query: 'nothing here', totalTimeoutMs: 5000, fetchImpl, signal: ctl.signal });
      await vi.advanceTimersByTimeAsync(20);
      ctl.abort();
      const result = await pending;
      expect('error' in result && result.cancelled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('预取消的 signal 不发任何网络请求', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const fetchImpl: FetchLike = vi.fn(async () => htmlResponse(''));
    const result = await webSearch({ query: 'anything', fetchImpl, signal: ctl.signal });
    expect('error' in result && result.cancelled).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
