import { describe, expect, it, vi } from 'vitest';
import { FAKE_SEARCH_HTML_BYTES, createFakeSearchFetch, fakeSearchHtml, isChatWebFakeEnabled } from './chat-web-fake.js';

describe('压测假搜索后端', () => {
  it('只有 NODE_ENV=test 且 CHAT_WEB_FAKE=1 才启用', () => {
    expect(isChatWebFakeEnabled({ NODE_ENV: 'test', CHAT_WEB_FAKE: '1' })).toBe(true);
    expect(isChatWebFakeEnabled({ NODE_ENV: 'production', CHAT_WEB_FAKE: '1' })).toBe(false);
    expect(isChatWebFakeEnabled({ NODE_ENV: 'development', CHAT_WEB_FAKE: '1' })).toBe(false);
    expect(isChatWebFakeEnabled({ CHAT_WEB_FAKE: '1' })).toBe(false);
    expect(isChatWebFakeEnabled({ NODE_ENV: 'test' })).toBe(false);
    expect(isChatWebFakeEnabled({ NODE_ENV: 'test', CHAT_WEB_FAKE: 'true' })).toBe(false);
  });

  it('生成的 HTML 约 300KB，且只有 5 条短 URL 结果', () => {
    const html = fakeSearchHtml();
    const size = Buffer.byteLength(html);
    expect(size).toBeGreaterThanOrEqual(FAKE_SEARCH_HTML_BYTES - 4_096);
    expect(size).toBeLessThanOrEqual(FAKE_SEARCH_HTML_BYTES + 8_192);
    expect(html.match(/class="b_algo"/g)).toHaveLength(5);
    expect(html).toContain('https://example.com/fcloud-benchmark/0');
    expect(html).toContain('https://example.com/fcloud-benchmark/4');
  });

  it('只响应必应搜索 URL；对 360、DDG 与真实网页直接抛错，杜绝出网', async () => {
    const fakeFetch = createFakeSearchFetch();
    const bing = await fakeFetch('https://www.bing.com/search?q=fcloud');
    expect(bing.status).toBe(200);
    expect(Buffer.byteLength(await bing.text())).toBeGreaterThan(250 * 1024);

    const otherFetch = vi.fn(fakeFetch);
    for (const url of [
      'https://news.so.com/ns?q=fcloud',
      'https://www.so.com/s?q=fcloud',
      'https://html.duckduckgo.com/html/',
      'https://example.com/arbitrary',
    ]) {
      await expect(otherFetch(url)).rejects.toThrow(/refuses non-Bing URLs/);
    }
  });
});
