// 对话回合 LLM 客户端的单测（issue #43）。用假 fetch 喂 SSE，不碰网络。
import { describe, expect, it, vi } from 'vitest';
import { BUILD_TYPES } from '@fcloud/shared';
import { ChatLlmError, buildToolSchema, runChatTurn, toolSchemaFor } from './chat-llm.js';

/** 把一串 chunk 对象拼成 SSE 文本。 */
function sse(chunks: Array<Record<string, unknown>>, opts: { done?: boolean } = {}): string {
  const parts = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`);
  if (opts.done !== false) parts.push('data: [DONE]\n\n');
  return parts.join('');
}

function delta(content?: string, toolCalls?: Array<{ name?: string; arguments?: string }>) {
  return {
    choices: [
      {
        delta: {
          ...(content !== undefined ? { content } : {}),
          ...(toolCalls ? { tool_calls: toolCalls.map((t) => ({ id: 'call_1', function: t })) } : {}),
        },
      },
    ],
  };
}

function stubFetch(body: string, init: { status?: number } = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(body, {
        status: init.status ?? 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    ),
  );
}

const base = { baseUrl: 'http://gw/v1', apiKey: 'k', model: 'm' };

describe('buildToolSchema', () => {
  it('只暴露一个 build 工具，必填 type + brief，type 枚举跟着 BUILD_TYPES 走', () => {
    const schema = buildToolSchema() as { type: string; function: { name: string; parameters: { required: string[]; properties: { type: { enum: string[] } } } } };
    expect(schema.function.name).toBe('build');
    expect(schema.function.parameters.required).toEqual(['type', 'brief']);
    expect(schema.function.parameters.properties.type.enum).toEqual([...BUILD_TYPES]);
  });

  it('type 枚举包含 docx / xlsx（issue #57：文档与表格也能从对话发起）', () => {
    const schema = buildToolSchema() as { function: { parameters: { properties: { type: { enum: string[] } } } } };
    expect(schema.function.parameters.properties.type.enum).toContain('docx');
    expect(schema.function.parameters.properties.type.enum).toContain('xlsx');
  });

  it('描述里写明「普通聊天不要调用」「需求不清楚先追问」', () => {
    const schema = buildToolSchema() as { function: { description: string } };
    expect(schema.function.description).toContain('普通聊天');
    expect(schema.function.description).toContain('不要');
    expect(schema.function.description).toContain('追问');
  });

  it('描述里点出 docx / xlsx 对应的用户说法', () => {
    const schema = buildToolSchema() as { function: { parameters: { properties: { type: { description: string } } } } };
    const desc = schema.function.parameters.properties.type.description;
    expect(desc).toContain('docx');
    expect(desc).toContain('xlsx');
    expect(desc).toContain('Word');
    expect(desc).toContain('Excel');
  });
});

describe('runChatTurn：纯文字（不调 build）', () => {
  it('拼出全文，并逐段回调 onDelta', async () => {
    stubFetch(sse([delta('你好'), delta('！有什么'), delta('可以帮你？'), { usage: { prompt_tokens: 12, completion_tokens: 9 }, choices: [] }]));
    const deltas: string[] = [];
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: '你好' }], onDelta: (d) => deltas.push(d) });

    expect(out.text).toBe('你好！有什么可以帮你？');
    expect(deltas).toEqual(['你好', '！有什么', '可以帮你？']);
    expect(out.build).toBeNull(); // 关键：「你好」不建任务
    expect(out.usage).toEqual({ promptTokens: 12, completionTokens: 9 });
    vi.unstubAllGlobals();
  });

  it('请求里带了 build 工具，但没设 tool_choice（让模型自己决定）', async () => {
    stubFetch(sse([delta('hi')]));
    const fn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    await runChatTurn({ ...base, messages: [{ role: 'user', content: '你好' }] });
    const body = JSON.parse((fn.mock.calls[0]![1] as { body: string }).body) as Record<string, unknown>;
    expect((body.tools as Array<{ function: { name: string } }>)[0]!.function.name).toBe('build');
    expect(body).not.toHaveProperty('tool_choice');
    expect(body.max_tokens).toBe(16384); // 默认单条上限（思考模型）
    vi.unstubAllGlobals();
  });
});

describe('runChatTurn：多模态 content（2026-12 视觉输入）', () => {
  it('无图时 content 仍是字符串（旧格式不变）', async () => {
    stubFetch(sse([delta('ok')]));
    const fn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    await runChatTurn({
      ...base,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '你好' },
      ],
    });
    const body = JSON.parse((fn.mock.calls[0]![1] as { body: string }).body) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(body.messages.map((m) => m.content)).toEqual(['sys', '你好']);
    expect(typeof body.messages[1]!.content).toBe('string');
    vi.unstubAllGlobals();
  });

  it('有图时 content 是数组，包含 text + image_url 且原样序列化', async () => {
    stubFetch(sse([delta('图里是一只猫')]));
    const fn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    await runChatTurn({
      ...base,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '这是什么？' },
            { type: 'image_url', image_url: { url: 'https://files.example.test/a.png?sig=x' } },
          ],
        },
      ],
    });
    const body = JSON.parse((fn.mock.calls[0]![1] as { body: string }).body) as {
      messages: Array<{ role: string; content: Array<{ type: string; image_url?: { url: string } }> }>;
    };
    expect(Array.isArray(body.messages[0]!.content)).toBe(true);
    expect(body.messages[0]!.content[0]).toEqual({ type: 'text', text: '这是什么？' });
    expect(body.messages[0]!.content[1]).toEqual({
      type: 'image_url',
      image_url: { url: 'https://files.example.test/a.png?sig=x' },
    });
    vi.unstubAllGlobals();
  });

  it('请求失败时 errored 响应 / 日志不包含图片 URL', async () => {
    const url = 'https://files.example.test/private.png?sig=secret';
    stubFetch('boom', { status: 400 });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    await expect(
      runChatTurn({ ...base, messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'image_url', image_url: { url } }] }] }),
    ).rejects.toBeInstanceOf(ChatLlmError);
    // chat-llm 本身不打印请求体；这条断言防的是以后有人加 debug 日志把 URL 带出去。
    expect(JSON.stringify(log.mock.calls)).not.toContain(url);
    expect(JSON.stringify(info.mock.calls)).not.toContain(url);
    log.mockRestore();
    info.mockRestore();
    vi.unstubAllGlobals();
  });
});

describe('runChatTurn：调用 build', () => {
  it('解析出 type + brief', async () => {
    stubFetch(
      sse([
        delta(undefined, [{ name: 'build' }]),
        // 参数分段到达（真实网关就是这样）
        delta(undefined, [{ arguments: '{"type":"site","brief":"做一个咖啡' }]),
        delta(undefined, [{ arguments: '馆介绍页，深色，含菜单和地图"}' }]),
        { usage: { prompt_tokens: 30, completion_tokens: 20 }, choices: [] },
      ]),
    );
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: '帮我做一个咖啡馆网站' }] });
    expect(out.build).toEqual({ type: 'site', brief: '做一个咖啡馆介绍页，深色，含菜单和地图' });
    expect(out.text).toBe('');
    vi.unstubAllGlobals();
  });

  it('参数不是合法 JSON → 当作没调（宁可多聊一句也不要瞎建任务）', async () => {
    stubFetch(sse([delta(undefined, [{ name: 'build' }]), delta(undefined, [{ arguments: '{"type":"site"' }])]));
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: 'x' }] });
    expect(out.build).toBeNull();
    vi.unstubAllGlobals();
  });

  it('type 不在允许列表 / brief 为空 → 不建任务', async () => {
    stubFetch(sse([delta(undefined, [{ name: 'build' }]), delta(undefined, [{ arguments: '{"type":"unknown","brief":"x"}' }])]));
    expect((await runChatTurn({ ...base, messages: [{ role: 'user', content: 'x' }] })).build).toBeNull();

    stubFetch(sse([delta(undefined, [{ name: 'build' }]), delta(undefined, [{ arguments: '{"type":"site","brief":"   "}' }])]));
    expect((await runChatTurn({ ...base, messages: [{ role: 'user', content: 'x' }] })).build).toBeNull();
    vi.unstubAllGlobals();
  });

  it('同时有文字和 build（先说一句再动手）也能拿到两者', async () => {
    stubFetch(
      sse([
        delta('好的，我来做。'),
        delta(undefined, [{ name: 'build' }]),
        delta(undefined, [{ arguments: '{"type":"slides","brief":"做 5 页产品介绍"}' }]),
      ]),
    );
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: '做个 PPT' }] });
    expect(out.text).toBe('好的，我来做。');
    expect(out.build).toEqual({ type: 'slides', brief: '做 5 页产品介绍' });
    vi.unstubAllGlobals();
  });
});

describe('runChatTurn：错误路径', () => {
  it('网关非 2xx → ChatLlmError（带状态码，原始内容在 raw 里）', async () => {
    stubFetch('{"error":"boom"}', { status: 502 });
    await expect(runChatTurn({ ...base, messages: [] })).rejects.toBeInstanceOf(ChatLlmError);
    await expect(runChatTurn({ ...base, messages: [] })).rejects.toThrow(/502/);
    vi.unstubAllGlobals();
  });

  it('超时（AbortError）→ 中文人话', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { signal: AbortSignal }) => {
        // 等 signal abort
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      }),
    );
    await expect(runChatTurn({ ...base, messages: [], timeoutMs: 50 })).rejects.toThrow(/超时/);
    vi.unstubAllGlobals();
  });

  it('静默超时：连续 N 个毫秒没有任何 chunk 才 abort（默认保护，不是整回合墙钟）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { signal: AbortSignal }) => {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      }),
    );
    await expect(runChatTurn({ ...base, messages: [], silenceTimeoutMs: 50 }))
      .rejects.toThrow(/无数据|静默/);
    vi.unstubAllGlobals();
  });

  it('半截 JSON chunk 被忽略，不影响整体', async () => {
    stubFetch('data: {"choices":[{"delta":{"content":"a"}}]}\n\ndata: {broken\n\ndata: {"choices":[{"delta":{"content":"b"}}]}\n\ndata: [DONE]\n\n');
    const out = await runChatTurn({ ...base, messages: [] });
    expect(out.text).toBe('ab');
    vi.unstubAllGlobals();
  });
});

describe('思考链（issue #51）', () => {
  const reasoningDelta = (text: string, field: 'reasoning' | 'reasoning_content' = 'reasoning') => ({
    choices: [{ delta: { [field]: text } }],
  });

  it.each(['reasoning', 'reasoning_content'] as const)('认 %s 字段，逐段回调', async (field) => {
    stubFetch(sse([reasoningDelta('先想第一步', field), reasoningDelta('再想第二步', field), delta('答案'), { choices: [{ delta: {}, finish_reason: 'stop' }] }]));
    const parts: string[] = [];
    const out = await runChatTurn({ ...base, messages: [], onReasoning: (d) => { parts.push(d); } });
    expect(parts).toEqual(['先想第一步', '再想第二步']);
    expect(out.reasoning).toBe('先想第一步再想第二步');
    expect(out.text).toBe('答案');
    vi.unstubAllGlobals();
  });

  it('两种字段混用也能拼起来（网关换名不丢推理）', async () => {
    stubFetch(sse([reasoningDelta('A', 'reasoning'), reasoningDelta('B', 'reasoning_content')]));
    const out = await runChatTurn({ ...base, messages: [] });
    expect(out.reasoning).toBe('AB');
    vi.unstubAllGlobals();
  });

  it('没有推理时 reasoning 是空串（非思考模型）', async () => {
    stubFetch(sse([delta('直接回答'), { choices: [{ delta: {}, finish_reason: 'stop' }] }]));
    const out = await runChatTurn({ ...base, messages: [] });
    expect(out.reasoning).toBe('');
    vi.unstubAllGlobals();
  });
});

describe('finish_reason（思考模型把输出用在推理上，review 阻塞项）', () => {
  it('length 且正文/工具调用都为空时能识别出来', async () => {
    stubFetch(
      sse([
        { choices: [{ delta: {}, finish_reason: null }] },
        { usage: { prompt_tokens: 500, completion_tokens: 16384 }, choices: [{ delta: {}, finish_reason: 'length' }] },
      ]),
    );
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: '帮我做一个咖啡馆网站' }] });
    expect(out.text).toBe('');
    expect(out.build).toBeNull();
    expect(out.finishReason).toBe('length');
    expect(out.usage.completionTokens).toBe(16384);
    vi.unstubAllGlobals();
  });

  it('正常 stop 时 finishReason=stop（不会被误判成空回复）', async () => {
    stubFetch(sse([delta('你好'), { choices: [{ delta: {}, finish_reason: 'stop' }] }]));
    const out = await runChatTurn({ ...base, messages: [] });
    expect(out.finishReason).toBe('stop');
    expect(out.text).toBe('你好');
    vi.unstubAllGlobals();
  });

  it('默认 max_tokens 是 16384（思考模型要留推理空间）', async () => {
    stubFetch(sse([delta('hi')]));
    const fn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    await runChatTurn({ ...base, messages: [] });
    const body = JSON.parse((fn.mock.calls[0]![1] as { body: string }).body) as Record<string, unknown>;
    expect(body.max_tokens).toBe(16384);
    vi.unstubAllGlobals();
  });
});

describe('runChatTurn：线上网关的分片格式（id 只在首个分片）', () => {
  // 线上实测：每个调用的首个分片带 id + index + name，后续参数分片只带 index。
  function piece(index: number, part: { id?: string; name?: string; arguments?: string }) {
    return {
      choices: [{
        delta: {
          tool_calls: [{
            index,
            ...(part.id ? { id: part.id } : {}),
            function: { ...(part.name ? { name: part.name } : {}), ...(part.arguments !== undefined ? { arguments: part.arguments } : {}) },
          }],
        },
      }],
    };
  }

  it('build：参数分片没有 id 也能拼回去', async () => {
    stubFetch(sse([
      piece(0, { id: 'call_00_x', name: 'build', arguments: '' }),
      piece(0, { arguments: '{"type": "site", ' }),
      piece(0, { arguments: '"brief": "母婴店首页"}' }),
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]));
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: '做个网站' }] });
    expect(out.build).toEqual({ type: 'site', brief: '母婴店首页' });
  });

  it('一次两个 remember：各自的参数归各自', async () => {
    stubFetch(sse([
      piece(0, { id: 'call_00_a', name: 'remember', arguments: '' }),
      piece(0, { arguments: '{"topic": "工作", "content": "做跨境电商"}' }),
      piece(1, { id: 'call_01_b', name: 'remember', arguments: '' }),
      piece(1, { arguments: '{"topic": "风格", ' }),
      piece(1, { arguments: '"content": "喜欢深色简洁"}' }),
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]));
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: 'x' }], tools: ['build', 'remember'] });
    expect(out.toolCalls).toEqual([
      { name: 'remember', call: { topic: '工作', content: '做跨境电商' } },
      { name: 'remember', call: { topic: '风格', content: '喜欢深色简洁' } },
    ]);
  });
});

describe('聊天侧联网工具（保守）', () => {
  it('web_search schema 最多 5 条，web_fetch 必填 url', () => {
    const search = toolSchemaFor('web_search') as {
      function: { name: string; description: string; parameters: { properties: { count: { maximum: number } } } };
    };
    expect(search.function.name).toBe('web_search');
    expect(search.function.description).toContain('最多 5 条');
    expect(search.function.description).toContain('最多调用 20 次');
    expect(search.function.parameters.properties.count.maximum).toBe(5);

    const fetch = toolSchemaFor('web_fetch') as {
      function: { name: string; description: string; parameters: { required: string[]; properties: { url: unknown } } };
    };
    expect(fetch.function.name).toBe('web_fetch');
    expect(fetch.function.description).toContain('最多调用 6 次');
    expect(fetch.function.description).toContain('直接打开相关官网的 news / blog / research');
    expect(fetch.function.parameters.required).toEqual(['url']);
  });

  it('解析 web_search 参数，count 超过 5 会被夹到 5', async () => {
    stubFetch(sse([
      delta(undefined, [{ name: 'web_search', arguments: '{"query":"anthropic research","count":9}' }]),
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]));
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: '查一下' }], tools: ['web_search'] });
    expect(out.toolCalls).toEqual([{ name: 'web_search', call: { query: 'anthropic research', count: 5 } }]);
  });

  it('解析 web_fetch 的 url', async () => {
    stubFetch(sse([
      delta(undefined, [{ name: 'web_fetch', arguments: '{"url":"https://example.com/a"}' }]),
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]));
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: '读一下' }], tools: ['web_fetch'] });
    expect(out.toolCalls).toEqual([{ name: 'web_fetch', call: { url: 'https://example.com/a' } }]);
  });

  it('工具不在 allowed 列表时忽略，不会偷偷联网', async () => {
    stubFetch(sse([
      delta(undefined, [{ name: 'web_search', arguments: '{"query":"x"}' }]),
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]));
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: 'x' }], tools: ['build'] });
    expect(out.toolCalls).toEqual([]);
  });
});

describe('3.16 对话思考强度', () => {
  it('配置了就带 reasoning_effort，null / 不传就不带', async () => {
    for (const [effort, expected] of [['low', 'low'], [null, undefined], [undefined, undefined]] as const) {
      stubFetch(sse([delta('hi')]));
      const fn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      await runChatTurn({ ...base, messages: [{ role: 'user', content: '你好' }], ...(effort !== undefined ? { reasoningEffort: effort } : {}) });
      const body = JSON.parse((fn.mock.calls[0]![1] as { body: string }).body) as Record<string, unknown>;
      expect(body.reasoning_effort).toBe(expected);
      vi.unstubAllGlobals();
    }
  });
});

describe('3.20 ask_user（选择题）', () => {
  it('解析问题与选项；同一轮的 build 作废', async () => {
    stubFetch(sse([
      delta(undefined, [{ name: 'ask_user', arguments: JSON.stringify({ question: '要做成网页还是 PPT？', options: ['网页', 'PPT', '网页'] }) }]),
    ]));
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: '帮我做个介绍' }], tools: ['build', 'ask_user'] });
    expect(out.ask).toEqual({ question: '要做成网页还是 PPT？', options: [{ label: '网页' }, { label: 'PPT' }] });
    expect(out.build).toBeNull();
    vi.unstubAllGlobals();
  });

  it('只有 1 个有效选项：当作没调用', async () => {
    stubFetch(sse([delta(undefined, [{ name: 'ask_user', arguments: JSON.stringify({ question: '确定吗？', options: ['确定'] }) }])]));
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: 'x' }], tools: ['ask_user'] });
    expect(out.ask).toBeNull();
    vi.unstubAllGlobals();
  });

  it('3.22：选项带说明（对象形式）', async () => {
    stubFetch(sse([delta(undefined, [{ name: 'ask_user', arguments: JSON.stringify({ question: '公式丢了，怎么处理？', options: [
      { label: '按教材例子补全', description: '用常见例题补上，Python 实现' },
      { label: '我把原题发给你', description: '' },
    ] }) }])]));
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: 'x' }], tools: ['ask_user'] });
    expect(out.ask).toEqual({ question: '公式丢了，怎么处理？', options: [
      { label: '按教材例子补全', description: '用常见例题补上，Python 实现' },
      { label: '我把原题发给你' },
    ] });
    vi.unstubAllGlobals();
  });

  it('没开放 ask_user 时忽略模型的调用', async () => {
    stubFetch(sse([delta(undefined, [{ name: 'ask_user', arguments: JSON.stringify({ question: 'q', options: ['a', 'b'] }) }])]));
    const out = await runChatTurn({ ...base, messages: [{ role: 'user', content: 'x' }], tools: ['build'] });
    expect(out.ask).toBeNull();
    vi.unstubAllGlobals();
  });

  it('schema：问题 + 2–4 个选项必填', () => {
    const schema = toolSchemaFor('ask_user') as { function: { name: string; parameters: { required: string[]; properties: { options: { minItems: number; maxItems: number } } } } };
    expect(schema.function.name).toBe('ask_user');
    expect(schema.function.parameters.required).toEqual(['question', 'options']);
    expect(schema.function.parameters.properties.options).toMatchObject({ minItems: 2, maxItems: 4 });
    // 3.22：每个选项是 { label, description }，前端显示成「标题 + 一行说明」
    expect(schema.function.parameters.properties.options).toMatchObject({ items: { type: 'object', required: ['label', 'description'] } });
  });
});
