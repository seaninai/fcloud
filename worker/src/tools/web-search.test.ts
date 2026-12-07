// worker web_search 参数接线：默认不抓 360，整次搜索有硬上限；显式配置才打开。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSandbox } from '../test-support/fakes.js';
import { webSearchTool } from './index.js';

const { webSearchMock } = vi.hoisted(() => ({ webSearchMock: vi.fn() }));
vi.mock('@fcloud/web-tools', () => ({ webSearch: webSearchMock, webFetch: vi.fn() }));

const okResult = { query: 'q', engine: 'bing', results: [], source: 'external' };

describe('worker web_search 参数接线', () => {
  beforeEach(() => {
    webSearchMock.mockReset();
    webSearchMock.mockResolvedValue(okResult);
  });

  it('不传 ctx.webSearch 时：thirdPartyFallback=false、totalTimeoutMs=40s', async () => {
    const sandbox = createFakeSandbox();
    await webSearchTool.run({ query: 'q' }, { sandbox });
    expect(webSearchMock).toHaveBeenCalledWith(expect.objectContaining({
      query: 'q',
      thirdPartyFallback: false,
      totalTimeoutMs: 40_000,
    }));
  });

  it('ctx.webSearch 显式开启/调整时原样透传（不会因为默认值变慢）', async () => {
    const sandbox = createFakeSandbox();
    await webSearchTool.run({ query: 'q' }, {
      sandbox,
      webSearch: { thirdPartyFallback: true, totalTimeoutMs: 8_000 },
    });
    expect(webSearchMock).toHaveBeenCalledWith(expect.objectContaining({
      thirdPartyFallback: true,
      totalTimeoutMs: 8_000,
    }));
  });
});
