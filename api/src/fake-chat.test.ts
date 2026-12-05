// issue #43 / review 意见 4：e2e 假模型的白名单与行为。
// 临时验证（不提交）：在 e2e 同款环境下（NODE_ENV=test + LLM_PROVIDER=fake）
// 确认 api 的对话回合走假模型、不访问网络。
import { describe, expect, it } from 'vitest';
import { isFakeChatEnabled, assertProviderAllowed, fakeChatOutcome } from './fake-chat.js';
import { runTurn } from './chat-turn.js';

describe('e2e 假模型（review 意见 4）', () => {
  it('只有 NODE_ENV=test 且 LLM_PROVIDER=fake 才启用', () => {
    expect(isFakeChatEnabled({ NODE_ENV: 'test', LLM_PROVIDER: 'fake' })).toBe(true);
    expect(isFakeChatEnabled({ NODE_ENV: 'production', LLM_PROVIDER: 'fake' })).toBe(false);
    expect(isFakeChatEnabled({ LLM_PROVIDER: 'fake' })).toBe(false);
    expect(isFakeChatEnabled({ NODE_ENV: 'test' })).toBe(false);
  });

  it('生产环境开 fake 直接拒绝启动', () => {
    expect(() => assertProviderAllowed({ NODE_ENV: 'production', LLM_PROVIDER: 'fake' })).toThrow(/只能在 NODE_ENV=test/);
    expect(() => assertProviderAllowed({ LLM_PROVIDER: 'nonsense' })).toThrow(/未知的 LLM_PROVIDER/);
    // 正常路径与合法 fake 都放行
    expect(() => assertProviderAllowed({})).not.toThrow();
    expect(() => assertProviderAllowed({ NODE_ENV: 'test', LLM_PROVIDER: 'fake' })).not.toThrow();
  });

  it('「你好」→ 只聊天（不 build）', () => {
    const out = fakeChatOutcome([{ role: 'user', content: '你好' }]);
    expect(out.build).toBeNull();
    expect(out.text).toContain('你好');
  });

  it('明确要网页 → 调 build(site)', () => {
    const out = fakeChatOutcome([{ role: 'user', content: '帮我做一个咖啡馆网站' }]);
    expect(out.build?.type).toBe('site');
    expect(out.build?.brief).toContain('咖啡馆');
  });

  // ---------- issue #57：docx / xlsx 也能从对话发起 ----------

  it.each([
    ['帮我做一份周报 Word 文档', 'docx'],
    ['写个本周周报', 'docx'],
    ['做一份项目方案书', 'docx'],
    ['起草一个放假通知', 'docx'],
    ['出一份季度分析报告', 'docx'],
    ['做一个 10 行的预算表', 'xlsx'],
    ['帮我做个月度预算 Excel', 'xlsx'],
    ['做一个开销清单', 'xlsx'],
    ['整理成一张统计表', 'xlsx'],
  ])('「%s」→ build(%s)', (text, expected) => {
    const out = fakeChatOutcome([{ role: 'user', content: text }]);
    expect(out.build?.type).toBe(expected);
    expect(out.build?.brief.length).toBeGreaterThan(0);
  });

  it('表格优先于文档：「做一份带表格的预算」判成 xlsx', () => {
    // 同时命中 DOCX_INTENT（报告/文档）与 XLSX_INTENT（表格/预算）时以表格为准。
    expect(fakeChatOutcome([{ role: 'user', content: '做一份带表格的预算' }]).build?.type).toBe('xlsx');
  });

  it('含糊请求不 build（仍然只聊天）', () => {
    expect(fakeChatOutcome([{ role: 'user', content: '帮我整理一下' }]).build).toBeNull();
    expect(fakeChatOutcome([{ role: 'user', content: '这个怎么弄比较好' }]).build).toBeNull();
  });

  it('runTurn 在 fake 模式下能触发 docx / xlsx 的 build', async () => {
    const ctx = { redis: {} as never, llm: { baseUrl: '', apiKey: '', model: '', maxOutputTokens: 800 }, fake: true };

    const docx = await runTurn(ctx, { turnId: 't1', history: [], userText: '帮我做一份周报 Word', onDelta: () => {} });
    expect(docx.build?.type).toBe('docx');

    const xlsx = await runTurn(ctx, { turnId: 't2', history: [], userText: '做一个预算表', onDelta: () => {} });
    expect(xlsx.build?.type).toBe('xlsx');
  });

  it('runTurn 在 fake 模式下不碰网络（不设 baseUrl 也能回）', async () => {
    const deltas: string[] = [];
    const out = await runTurn(
      { redis: {} as never, llm: { baseUrl: '', apiKey: '', model: '', maxOutputTokens: 800 }, fake: true },
      { turnId: 't', history: [], userText: '你好', onDelta: (d) => { deltas.push(d); } },
    );
    expect(out.text.length).toBeGreaterThan(0);
    expect(deltas.join('')).toBe(out.text); // 流式拼接 = 全文
    expect(out.build).toBeNull();
  });

  it('runTurn 在 fake 模式下也能触发 build', async () => {
    const out = await runTurn(
      { redis: {} as never, llm: { baseUrl: '', apiKey: '', model: '', maxOutputTokens: 800 }, fake: true },
      { turnId: 't', history: [], userText: '帮我做一个网站', onDelta: () => {} },
    );
    expect(out.build?.type).toBe('site');
  });
});
