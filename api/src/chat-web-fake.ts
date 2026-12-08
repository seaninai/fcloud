// 压测专用的假搜索后端（严格白名单，绝不访问网络）。
//
// 启用条件只有一条：**NODE_ENV=test 且 CHAT_WEB_FAKE=1**。
// 生产（NODE_ENV 未设置或为其它值）即使误设 CHAT_WEB_FAKE 也返回 false，
// 调用方据此完全不注入 fetchImpl，真实搜索路径保持原样。
//
// 为什么不是普通单测替身：OOM 压测要在真实 API 容器里走完整的
// chat-turn → web_search → 拼 HTML → 回灌消息链路。替换点必须只有一个
// （webSearch 的 fetchImpl），这样被压的是生产同一套解析 / 限额 / 回灌代码。
import type { FetchLike } from '@fcloud/web-tools';

/** 每个搜索 attempt 返回约 300KB 的确定性 HTML（5 条结果，长标题 + 长摘要）。 */
export const FAKE_SEARCH_HTML_BYTES = 300 * 1024;

export function isChatWebFakeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.NODE_ENV ?? '').trim() === 'test' && (env.CHAT_WEB_FAKE ?? '').trim() === '1';
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 生成约 300KB 的必应结果页。5 条结果的 URL 保持完整、短且唯一；
 * 长标题和长摘要共同把响应撑到目标大小，用于压测解析与回灌体积。
 */
export function fakeSearchHtml(query = 'fcloud benchmark'): string {
  const rows: string[] = [];
  const rowCount = 5;
  const targetRowBytes = Math.floor(FAKE_SEARCH_HTML_BYTES / rowCount);
  for (let index = 0; index < rowCount; index += 1) {
    const title = `fcloud benchmark result ${index} ${'T'.repeat(Math.max(0, Math.floor(targetRowBytes / 2) - 40))}`;
    const snippet = `Deterministic snippet ${index}. ${'S'.repeat(Math.max(0, Math.floor(targetRowBytes / 2) - 60))}`;
    rows.push(
      `<li class="b_algo"><h2><a href="https://example.com/fcloud-benchmark/${index}">${escapeHtml(title)}</a></h2>` +
      `<p>${escapeHtml(snippet)}</p></li>`,
    );
  }
  return `<!doctype html><html><head><title>fcloud benchmark search</title></head><body>` +
    `<p>${escapeHtml(query)}</p>${rows.join('\n')}</body></html>`;
}

/**
 * 假 fetch：只认必应搜索 URL，其它（含 360 / DDG / 真实网页）一律抛错，
 * 保证压测期间不会有任何出网请求。返回的 HTML 精确到目标字节附近。
 */
export function createFakeSearchFetch(): FetchLike {
  const html = fakeSearchHtml();
  const bytes = Buffer.byteLength(html);
  return async (url: string): Promise<Response> => {
    if (!url.startsWith('https://www.bing.com/search')) {
      throw new Error('fake search backend refuses non-Bing URLs');
    }
    return new Response(html, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': String(bytes) },
    });
  };
}
