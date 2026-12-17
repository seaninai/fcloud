import { describe, expect, it } from 'vitest';
import { chatCompletionsUrl, createOpenAICompatClient, appendToolCallDelta, finalizeToolCalls } from './openai.js';
import { LLMEmptyResponseError, LLMHttpError } from './types.js';
import { sseResponse } from '../test-support/fakes.js';

const req = { messages: [{ role: 'user' as const, content: 'hi' }] };

describe('chatCompletionsUrl', () => {
  it('补上 /chat/completions', () => {
    expect(chatCompletionsUrl('https://gw.example/v1')).toBe('https://gw.example/v1/chat/completions');
    expect(chatCompletionsUrl('https://gw.example/v1/')).toBe('https://gw.example/v1/chat/completions');
    expect(chatCompletionsUrl('https://gw.example/v1/chat/completions')).toBe('https://gw.example/v1/chat/completions');
  });
});

describe('appendToolCallDelta', () => {
  it('同一 id 的多个 delta 累积成一条', () => {
    const list: any[] = [];
    appendToolCallDelta(list, { index: 0, id: 'a', function: { name: 'read_file', arguments: '' } });
    appendToolCallDelta(list, { index: 0, id: 'a', function: { arguments: '{"path":' } });
    appendToolCallDelta(list, { index: 0, id: 'a', function: { arguments: '"x"}' } });
    expect(list).toHaveLength(1);
    expect(list[0].function).toEqual({ name: 'read_file', arguments: '{"path":"x"}' });
  });

  it('网关把两个并行调用的 index 都写成 0 时不能粘连（FinalCheck 踩过的坑）', () => {
    const list: any[] = [];
    appendToolCallDelta(list, { index: 0, id: 'a', function: { name: 'read_file' } });
    appendToolCallDelta(list, { index: 0, id: 'a', function: { arguments: '{"path":"a"}' } });
    appendToolCallDelta(list, { index: 0, id: 'b', function: { name: 'list_dir' } });
    appendToolCallDelta(list, { index: 0, id: 'b', function: { arguments: '{"path":"b"}' } });
    expect(list).toHaveLength(2);
    expect(list[0].function.name).toBe('read_file');
    expect(list[1].function.name).toBe('list_dir');
    expect(list[1].function.arguments).toBe('{"path":"b"}');
  });

  it('缺 id 时按 name 变化拆成两条', () => {
    const list: any[] = [];
    appendToolCallDelta(list, { index: 0, function: { name: 'grep', arguments: '{"pattern":"a"}' } });
    appendToolCallDelta(list, { index: 0, function: { name: 'exec', arguments: '{"cmd":"ls"}' } });
    expect(list).toHaveLength(2);
  });

  it('finalize 补 id 并丢掉空调用', () => {
    const list: any[] = [{ id: '', type: 'function', function: { name: 'x', arguments: '' } }, { id: '', type: 'function', function: { name: '', arguments: '{}' } }];
    const out = finalizeToolCalls(list);
    expect(out).toHaveLength(1);
    expect(out[0]?.id).toBe('call_1');
    expect(out[0]?.function.arguments).toBe('{}');
  });
});

describe('createOpenAICompatClient', () => {
  it('解析流式正文与 usage，且不带 tool_choice', async () => {
    let captured: any;
    const client = createOpenAICompatClient({
      baseUrl: 'https://gw.example/v1',
      apiKey: 'test-key-not-real',
      model: 'm',
      fetchImpl: async (_url, init) => {
        captured = JSON.parse(String(init?.body));
        return sseResponse([
          { choices: [{ delta: { content: '你' } }] },
          { choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 } },
        ]);
      },
    });
    const deltas: string[] = [];
    const result = await client.complete({ ...req, tools: [{ type: 'function', function: { name: 'read_file', description: 'd', parameters: {} } }], onDelta: (t) => deltas.push(t) });
    expect(result.content).toBe('你好');
    expect(result.toolCalls).toEqual([]);
    expect(result.usage).toEqual({ promptTokens: 12, completionTokens: 3, cachedTokens: 0 });
    expect(deltas).toEqual(['你', '好']);
    expect(captured.stream).toBe(true);
    expect(captured.stream_options).toEqual({ include_usage: true });
    expect(captured).not.toHaveProperty('tool_choice');
  });

  it('思考模型：推理增量走 onReasoning，新工具调用名出现时回调一次 onToolCallStart', async () => {
    const client = createOpenAICompatClient({
      baseUrl: 'https://gw.example/v1/',
      apiKey: 'k',
      model: 'm',
      fetchImpl: async () =>
        sseResponse([
          { choices: [{ delta: { reasoning: '先想' } }] },
          { choices: [{ delta: { reasoning_content: '一下' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: '' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"a"}' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', type: 'function', function: { name: 'exec', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] },
        ]),
    });
    const reasoning: string[] = [];
    const started: string[] = [];
    await client.complete({ ...req, onReasoning: (t) => reasoning.push(t), onToolCallStart: (n) => started.push(n) });
    expect(reasoning).toEqual(['先想', '一下']);
    expect(started).toEqual(['write_file', 'exec']);
  });

  it('推理把输出上限用光（finish_reason=length、无正文无工具）时报明确的错', async () => {
    const client = createOpenAICompatClient({
      baseUrl: 'https://gw.example/v1/',
      apiKey: 'k',
      model: 'm',
      fetchImpl: async () => sseResponse([
        { choices: [{ delta: { reasoning: '想了很久' } }] },
        { choices: [{ delta: {}, finish_reason: 'length' }] },
      ]),
    });
    await expect(client.complete(req)).rejects.toThrow('模型输出达到上限');
  });

  it('tool_calls 分两个 chunk 也能拼对', async () => {
    const client = createOpenAICompatClient({
      baseUrl: 'https://gw.example/v1/',
      apiKey: 'k',
      model: 'm',
      fetchImpl: async () =>
        sseResponse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: '' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"index.html",' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"content":"hi"}' } }] }, finish_reason: 'tool_calls' }] },
          { choices: [], usage: { prompt_tokens: 5, completion_tokens: 7 } },
        ]),
    });
    const res = await client.complete({ ...req, tools: [{ type: 'function', function: { name: 'write_file', description: 'd', parameters: {} } }] });
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.function).toEqual({ name: 'write_file', arguments: '{"path":"index.html","content":"hi"}' });
    expect(res.finishReason).toBe('tool_calls');
    expect(res.usage.completionTokens).toBe(7);
  });

  it('空回复抛 LLMEmptyResponseError（非流式 + thinking 的坑）', async () => {
    const client = createOpenAICompatClient({
      baseUrl: 'https://gw.example/v1',
      apiKey: 'k',
      model: 'm',
      fetchImpl: async () => sseResponse([{ choices: [{ delta: {} }] }]),
    });
    await expect(client.complete(req)).rejects.toBeInstanceOf(LLMEmptyResponseError);
  });

  it('HTTP 错误抛 LLMHttpError，且信息里不含 key', async () => {
    const secret = 'test-secret-value-should-not-leak-into-errors';
    const client = createOpenAICompatClient({
      baseUrl: 'https://gw.example/v1',
      apiKey: secret,
      model: 'm',
      streamUsage: false,
      fetchImpl: async () => new Response('{"error":"bad gateway"}', { status: 502 }),
    });
    const err = (await client.complete(req).catch((e: unknown) => e)) as LLMHttpError;
    expect(err).toBeInstanceOf(LLMHttpError);
    expect(err.status).toBe(502);
    expect(err.message).not.toContain(secret);
  });

  it('网关不认 stream_options 时降级重试一次', async () => {
    let calls = 0;
    const bodies: any[] = [];
    const client = createOpenAICompatClient({
      baseUrl: 'https://gw.example/v1',
      apiKey: 'k',
      model: 'm',
      fetchImpl: async (_url, init) => {
        calls++;
        bodies.push(JSON.parse(String(init?.body)));
        if (calls === 1) return new Response('{"error":"unknown field stream_options"}', { status: 400 });
        return sseResponse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]);
      },
    });
    const res = await client.complete(req);
    expect(calls).toBe(2);
    expect(bodies[0].stream_options).toEqual({ include_usage: true });
    expect(bodies[1]).not.toHaveProperty('stream_options');
    expect(res.content).toBe('ok');
  });

  it('不带 tools 的请求不带 tools 字段（收尾轮）', async () => {
    let captured: any;
    const client = createOpenAICompatClient({
      baseUrl: 'https://gw.example/v1',
      apiKey: 'k',
      model: 'm',
      fetchImpl: async (_url, init) => {
        captured = JSON.parse(String(init?.body));
        return sseResponse([{ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }]);
      },
    });
    await client.complete(req);
    expect(captured).not.toHaveProperty('tools');
  });
});

describe('套餐并发超限（3.5.0）', () => {
  it('400 tier_limit_exceeded：不再「去掉 stream_options 立刻重发」，直接抛给模型调用排队处理', async () => {
    let calls = 0;
    const client = createOpenAICompatClient({
      baseUrl: 'http://llm.test/v1',
      apiKey: 'k',
      model: 'm',
      fetchImpl: async () => {
        calls += 1;
        return new Response('{"error":{"code":"tier_limit_exceeded","message":"Plan concurrency limit exceeded (10)"}}', { status: 400 });
      },
    });
    const err = await client.complete({ messages: [{ role: 'user', content: 'hi' }] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LLMHttpError);
    expect((err as LLMHttpError).status).toBe(400);
    expect(calls).toBe(1);
  });
});

describe('3.16 思考强度', () => {
  const capture = async (reasoningEffort?: 'low' | 'medium' | null) => {
    let captured: any;
    const client = createOpenAICompatClient({
      baseUrl: 'https://gw.example/v1', apiKey: 'k', model: 'm',
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      fetchImpl: async (_url, init) => {
        captured = JSON.parse(String(init?.body));
        return sseResponse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]);
      },
    });
    await client.complete({ messages: [{ role: 'user', content: 'hi' }] });
    return captured;
  };
  it('配置了就带 reasoning_effort；没配置 / null 不带', async () => {
    expect((await capture('medium')).reasoning_effort).toBe('medium');
    expect(await capture(null)).not.toHaveProperty('reasoning_effort');
    expect(await capture()).not.toHaveProperty('reasoning_effort');
  });
  it('推理吃光额度的空回复带上 usage，调用方能记账', async () => {
    const client = createOpenAICompatClient({
      baseUrl: 'https://gw.example/v1', apiKey: 'k', model: 'm',
      fetchImpl: async () => sseResponse([
        { choices: [{ delta: { reasoning_content: '想……' }, finish_reason: 'length' }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 32768 } },
      ]),
    });
    const err = await client.complete({ messages: [{ role: 'user', content: 'hi' }] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LLMEmptyResponseError);
    expect((err as LLMEmptyResponseError).usage?.completionTokens).toBe(32768);
    expect((err as LLMEmptyResponseError).finishReason).toBe('length');
  });
});
