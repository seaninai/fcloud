import { describe, expect, it, vi } from 'vitest';
import type { LLMClient } from '../llm/types.js';
import { parseVisualOutput, runVisualReview, VISUAL_CHECK_NAME } from './visual.js';
import type { ViewportReport } from './report.js';

const vp = (name: 'desktop' | 'mobile', shot = true): ViewportReport => ({
  name, width: name === 'desktop' ? 1280 : 390, height: 800, consoleErrors: [], failedRequests: [], overflowPx: 0,
  ...(shot ? { screenshot: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) } : {}),
});
const llm = (content: string | Error): LLMClient & { complete: ReturnType<typeof vi.fn> } => ({
  complete: vi.fn(async () => {
    if (content instanceof Error) throw content;
    return { content, toolCalls: [], usage: { promptTokens: 2000, completionTokens: 50 }, finishReason: 'stop' };
  }),
});

describe('视觉验收（3.10.0）', () => {
  it('解析：容忍 ```json 包裹；blocking 不是数组就算解析失败', () => {
    expect(parseVisualOutput('```json\n{"blocking":["手机上标题被图片盖住"],"minor":[]}\n```')).toEqual({ blocking: ['手机上标题被图片盖住'], minor: [] });
    expect(parseVisualOutput('{"ok":true}')).toBeNull();
    expect(parseVisualOutput('没问题')).toBeNull();
  });

  it('把两张截图都发给模型，有严重问题 → 未通过', async () => {
    const client = llm('{"blocking":["手机上三列卡片挤在一起"],"minor":["留白偏多"]}');
    const out = await runVisualReview({ llm: client, prompt: '做个咖啡馆网站', viewports: [vp('desktop'), vp('mobile')] });
    expect(out.check).toMatchObject({ name: VISUAL_CHECK_NAME, ok: false });
    expect(out.check!.detail).toContain('手机上三列卡片挤在一起');
    expect(out.usage.promptTokens).toBe(2000);
    const req = client.complete.mock.calls[0]![0];
    const parts = req.messages[1].content as Array<{ type: string }>;
    expect(parts.filter((p) => p.type === 'image_url')).toHaveLength(2);
    expect(req.tools).toBeUndefined();
  });

  it('没问题 → 通过；没截图 / 模型出错 / 不是 JSON → 跳过（check=null）', async () => {
    expect((await runVisualReview({ llm: llm('{"blocking":[]}'), prompt: 'x', viewports: [vp('desktop')] })).check?.ok).toBe(true);
    expect((await runVisualReview({ llm: llm('{}'), prompt: 'x', viewports: [vp('desktop', false)] })).check).toBeNull();
    expect((await runVisualReview({ llm: llm(new Error('400')), prompt: 'x', viewports: [vp('desktop')] })).check).toBeNull();
    expect((await runVisualReview({ llm: llm('看起来不错'), prompt: 'x', viewports: [vp('desktop')] })).check).toBeNull();
  });
});
