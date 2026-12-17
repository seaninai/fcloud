// 3.24 主动记忆：用户说到自己时并行挑出值得长期记住的事。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatSystemPrompt } from './chat-turn.js';
import { EXPLICIT_REMEMBER, extractMemories, recentUserTexts, rememberedFooter, shouldExtractMemory } from './memory-extract.js';

afterEach(() => vi.unstubAllGlobals());

function stubSse(calls: Array<{ topic: string; content: string }>): ReturnType<typeof vi.fn> {
  const chunks = calls.map((c, i) => ({
    choices: [{ delta: { tool_calls: [{ index: i, id: `call_${i}`, function: { name: 'remember', arguments: JSON.stringify(c) } }] } }],
  }));
  const body = [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n'].join('');
  const fetchMock = vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('什么时候跑记忆提取', () => {
  it('说到自己 → 跑（中英文）', () => {
    expect(shouldExtractMemory('我是哈理工软件工程大三的，在准备秋招')).toBe(true);
    expect(shouldExtractMemory('I am a backend developer in Dublin')).toBe(true);
    expect(shouldExtractMemory('帮我看看我的 GitHub 项目')).toBe(true);
  });
  it('明确要求「记住」→ 交给主模型，不跑这里（避免记两遍）', () => {
    expect(EXPLICIT_REMEMBER.test('你怎么不记下来？我的个人信息')).toBe(true);
    expect(shouldExtractMemory('你怎么不记下来？我的个人信息')).toBe(false);
    expect(shouldExtractMemory('Please remember that I prefer TypeScript')).toBe(false);
  });
  it('跟自己无关 / 太短 → 不跑', () => {
    expect(shouldExtractMemory('LFU 缓存怎么实现 O(1)')).toBe(false);
    expect(shouldExtractMemory('我好了')).toBe(false);
    expect(shouldExtractMemory('mysterious myth')).toBe(false);
  });
});

describe('extractMemories', () => {
  it('把模型挑出的 remember 调用原样交回（最多 5 条），请求里带已有记忆和最近的话', async () => {
    const fetchMock = stubSse([
      { topic: '学业', content: '用户是某理工大学软件工程大三学生' },
      { topic: '求职', content: '用户在准备后端秋招' },
    ]);
    const out = await extractMemories(
      { llm: { baseUrl: 'http://gw/v1', apiKey: 'k', model: 'm' } },
      { userTexts: ['帮我点评项目', '我是软件工程大三的，在准备后端秋招'], existing: '- 品牌：用户的工作室叫 X' },
    );
    expect(out.calls).toEqual([
      { topic: '学业', content: '用户是某理工大学软件工程大三学生' },
      { topic: '求职', content: '用户在准备后端秋招' },
    ]);
    const request = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body) as {
      tools: Array<{ function: { name: string } }>; messages: Array<{ content: string }>; reasoning_effort?: string; stream?: boolean;
    };
    expect(request.tools.map((t) => t.function.name)).toEqual(['remember']);
    expect(request.messages[1]!.content).toContain('用户的工作室叫 X');
    expect(request.messages[1]!.content).toContain('【最新】我是软件工程大三的');
    // 网关的坑：非流式 + 思考会返回空，必须走流式
    expect(request.stream).toBe(true);
  });

  it('没有值得记的 → 空列表', async () => {
    stubSse([]);
    const out = await extractMemories({ llm: { baseUrl: 'http://gw/v1', apiKey: 'k', model: 'm' } }, { userTexts: ['我想问个问题'], existing: null });
    expect(out.calls).toEqual([]);
  });
});

describe('recentUserTexts', () => {
  it('只取用户的话，最多 4 条（含本条），旧的在前，过长截断', () => {
    const history = [
      { role: 'user' as const, content: 'a' }, { role: 'assistant' as const, content: '回答' },
      { role: 'user' as const, content: 'b' }, { role: 'user' as const, content: [{ type: 'text' as const, text: 'c' }] },
      { role: 'user' as const, content: 'd' },
    ];
    expect(recentUserTexts(history, 'x'.repeat(2000))).toEqual(['b', 'c', 'd', 'x'.repeat(1500)]);
  });
});

describe('rememberedFooter：回复停在冒号上', () => {
  it('「现在补上：」且记了东西 → 补一句记了哪些（去重）', () => {
    expect(rememberedFooter('你说得对，现在补上：', ['学业', '规划', '学业'])).toBe('\n\n已记下：学业、规划（可在设置 → 记忆里查看）');
  });
  it('回复完整，或这一轮没记 → 不补', () => {
    expect(rememberedFooter('好的，已经帮你整理好了。', ['学业'])).toBeNull();
    expect(rememberedFooter('现在补上：', [])).toBeNull();
  });
});

describe('主模型系统提示', () => {
  it('后台在记的那一轮：告诉主模型不用调 remember，但 forget 仍可用', () => {
    const prompt = chatSystemPrompt(undefined, { memory: true, rememberTool: false });
    expect(prompt).toContain('系统会在后台自动整理进长期记忆');
    expect(prompt).toContain('调用 forget');
    expect(prompt).not.toContain('主动调用 remember');
  });
  it('平时照旧', () => {
    expect(chatSystemPrompt(undefined, { memory: true, rememberTool: true })).toContain('主动调用 remember');
  });
});
