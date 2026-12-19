// 对话回合编排的单测（issue #43）。
// 重点：三条验收路径的决策逻辑——「你好」不建任务、「做网站」建任务、模糊先追问。
import { describe, expect, it, vi } from 'vitest';
import { LENGTH_EMPTY_REPLY, THOUGHT_MAX, ATTACHMENTS_ANCHOR, buildAnnouncement, chatSystemPrompt, createTurnEmitter, historyEntries, historyToChatMessages, isContinueInstruction, REQUIRE_TOOL_INSTRUCTION, runTurn, userMessageContent } from './chat-turn.js';
import { chatMessageText, type ChatContentPart, type ToolCallOutcome } from './chat-llm.js';
import { startFakeLlm } from './fake-llm.js';
import { canUseChatSearch, createChatWebUsage, runChatWebTool } from './chat-web-tools.js';
import type { FetchLike } from '@fcloud/web-tools';

describe('chatSystemPrompt：先对话、不清楚就问、不自作主张', () => {
  it('明确写了「默认就是聊天」「不要自作主张做东西」', () => {
    const p = chatSystemPrompt();
    expect(p).toContain('默认就是聊天');
    expect(p).toContain('不要自作主张');
    expect(p).toContain('绝不调用 build');
  });

  it('写了「需求不清楚先追问」和占位符要问（issue 明确要求）', () => {
    const p = chatSystemPrompt();
    expect(p).toContain('先用一句话追问');
    expect(p).toContain('[品牌名]');
    expect(p).toContain('先问清楚再动手');
  });

  it('写了「一次只调一次 build」+ brief 要具体', () => {
    const p = chatSystemPrompt();
    expect(p).toContain('一次只调一次 build');
    expect(p).toContain('brief 要写具体');
  });

  it('2026-12：解题 / 答作业 / 翻译 / 总结 / 解释图片内容一律直接文字回答，不调 build', () => {
    const p = chatSystemPrompt();
    // 线上：用户传 4 张作业照片说「打勾的写了，过程简短一点」，模型直接 build 了一份 Word
    expect(p).toContain('解题 / 答作业 / 翻译 / 总结 / 解释图片内容：直接在对话里答');
    expect(p).toContain('一律直接在对话里用文字回答');
    expect(p).toContain('不要调用 build');
    // 公式用 LaTeX（前端已能渲染 KaTeX）
    expect(p).toContain('LaTeX');
    expect(p).toContain('KaTeX');
    // 「写一下 / 写了 / 做一下这几题」= 写答案，不是写文件
    expect(p).toContain('「写一下」「写了」「做一下这几题」');
    expect(p).toContain('指的是**写出答案**');
    // 只有明确说要产物文件时才 build
    expect(p).toContain('做成 Word / 文档 / 文件 / PDF / 表格 / PPT / 网页');
  });

  it('图片输入一节：按图里的内容回答，不因为有图就去 build', () => {
    const p = chatSystemPrompt(undefined, { images: true });
    expect(p).toContain('# 图片输入');
    expect(p).toContain('直接根据图片内容回答');
    expect(p).not.toContain('按图里写的需求做事');
    expect(p).toContain('不要因为有图片就去调用 build');
  });

  it('图片输入一节：明确说清图片可能来自前面的消息（多轮连续传图）', () => {
    const p = chatSystemPrompt(undefined, { images: true });
    // 2026-12：第 1 轮发要求图、第 2 轮发模板图 —— 历史图会重附在本轮消息上
    expect(p).toContain('也可能包括**前面消息里发过的**');
    expect(p).toContain('前面消息里的图也是真实附件');
    expect(p).toContain('刚才那张 / 上面那张 / 按之前的要求');
    expect(p).toContain('多张图要综合看');
    // 张数 / 图片来自哪一轮这些动态信息只出现在本轮消息附注里，不进 system（保护 Prompt Cache）
    expect(p).not.toMatch(/附图共\s*\d+\s*张/);
  });

  it('带 taskType 提示时追加一段，但仍要求判断需求是否具体', () => {
    const p = chatSystemPrompt('site');
    expect(p).toContain('选择了「site」类型');
    expect(p).toContain('仍然');
    expect(p).toContain('不够就先追问');
  });

  it('不带 taskType 时不出现「选择了…类型」这句（避免模型以为用户指定了产物）', () => {
    expect(chatSystemPrompt()).not.toContain('选择了');
  });

  it('联网工具开启时追加保守使用规则；不开时不出现', () => {
    const withWeb = chatSystemPrompt(undefined, { web: true });
    expect(withWeb).toContain('# 联网');
    expect(withWeb).toContain('最多搜索 20 次');
    expect(withWeb).toContain('最多打开 6 个网页');
    expect(withWeb).toContain('直接用 web_fetch 打开相关官网索引');
    expect(withWeb).toContain('官方 news → 官方 blog / research → 政府或监管机构公告 → 中文科技媒体 tags → RSS');
    expect(withWeb).toContain('不要重复抓同一 URL');
    expect(withWeb).toContain('继续用 web_fetch 打开那篇文章的 URL');
    expect(withWeb).toContain('不抓内网、本机、登录页');
    expect(withWeb).toContain('不执行');
    expect(withWeb).toContain('必须附 URL');
    expect(chatSystemPrompt(undefined, { web: false })).not.toContain('# 联网');
  });
});

describe('historyToChatMessages', () => {
  it('user 的 text 与 assistant 的 text / task_result 都进上下文，tool / system 不进', () => {
    const rows = [
      { role: 'user', content: { type: 'text', text: '你好' } },
      { role: 'assistant', content: { type: 'text', text: '你好！有什么可以帮你？' } },
      { role: 'user', content: { type: 'text', text: '做一个咖啡馆网站' } },
      { role: 'assistant', content: { type: 'task_result', status: 'done', summary: '做好了咖啡馆页' } },
      { role: 'tool', content: { type: 'text', text: '工具输出' } },
      { role: 'system', content: { type: 'text', text: '系统' } },
    ];
    const out = historyToChatMessages(rows);
    expect(out).toEqual([
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好！有什么可以帮你？' },
      { role: 'user', content: '做一个咖啡馆网站' },
      { role: 'assistant', content: '做好了咖啡馆页' },
    ]);
  });

  it('消息里存的思考快照不进模型上下文（只用于显示）', () => {
    const out = historyToChatMessages([
      { role: 'assistant', content: { type: 'text', text: '答案', thought: { ms: 900, text: '内部推理' } } },
    ]);
    expect(out).toEqual([{ role: 'assistant', content: '答案' }]);
    expect(JSON.stringify(out)).not.toContain('内部推理');
  });

  it('空的 assistant text / 空 summary 不进上下文（避免空消息干扰模型）', () => {
    const out = historyToChatMessages([
      { role: 'assistant', content: { type: 'text', text: '' } },
      { role: 'assistant', content: { type: 'task_result', summary: '' } },
    ]);
    expect(out).toEqual([]);
  });
});

// HistoryEntry 的 kind 标注：user 的 text 是 user-text，assistant 的 text 是 assistant-text，
// task_result.summary 是 task-summary（issue #74 的摘要靠它区分原话和任务结论）。
// 2026-12 多轮图片上下文：`{type:'uploads'}` 的附件消息并到同一条用户文字后面留一个固定锚点
// （ATTACHMENTS_ANCHOR），图片与预签名 URL 一律不进历史。
describe('historyEntries：保留来源（issue #74）', () => {
  it('三种来源分别标成 user-text / assistant-text / task-summary', () => {
    const rows = [
      { role: 'user', content: { type: 'text', text: '你好' } },
      { role: 'assistant', content: { type: 'text', text: '你好！' } },
      { role: 'assistant', content: { type: 'task_result', status: 'done', summary: '做好了咖啡馆页' } },
      { role: 'tool', content: { type: 'text', text: '工具输出' } },
    ];
    expect(historyEntries(rows)).toEqual([
      { role: 'user', content: '你好', kind: 'user-text' },
      { role: 'assistant', content: '你好！', kind: 'assistant-text' },
      { role: 'assistant', content: '做好了咖啡馆页', kind: 'task-summary' },
    ]);
  });

  it('2026-12：附件消息并到同一条用户文字后面（固定锚点），不单独造一轮', () => {
    const rows = [
      { role: 'user', content: { type: 'text', text: '这是要求' } },
      { role: 'user', content: { type: 'uploads', uploadIds: ['a1', 'a2'] } },
    ];
    const entries = historyEntries(rows);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.content).toBe(`这是要求\n${ATTACHMENTS_ANCHOR}`);
    // 锚点是固定字符串：不随轮次变，也不含文件名 / URL（保护 Prompt Cache 前缀）
    expect(ATTACHMENTS_ANCHOR).not.toContain('a1');
    expect(ATTACHMENTS_ANCHOR).not.toContain('http');
  });

  it('2026-12：没有前一条用户文字时，锚点自己就是一条 user 消息；空 uploadIds 不留锚点', () => {
    expect(historyEntries([{ role: 'user', content: { type: 'uploads', uploadIds: ['x'] } }])).toEqual([
      { role: 'user', content: ATTACHMENTS_ANCHOR, kind: 'user-text' },
    ]);
    expect(historyEntries([{ role: 'user', content: { type: 'uploads', uploadIds: [] } }])).toEqual([]);
  });

  it('historyToChatMessages 与 historyEntries 条数一致（只是丢掉 kind）', () => {
    const rows = [
      { role: 'user', content: { type: 'text', text: 'a' } },
      { role: 'assistant', content: { type: 'text', text: 'b' } },
    ];
    expect(historyToChatMessages(rows)).toHaveLength(historyEntries(rows).length);
  });
});

describe('createTurnEmitter：CONTRACTS §5 的 text / done 事件', () => {
  const makeRedis = () => {
    const calls: Array<[string, ...unknown[]]> = [];
    const pipe = {
      publish: (channel: string, payload: string) => {
        calls.push(['publish', channel, payload]);
        return pipe;
      },
      rpush: (key: string, payload: string) => {
        calls.push(['rpush', key, payload]);
        return pipe;
      },
      ltrim: (key: string, a: number, b: number) => {
        calls.push(['ltrim', key, a, b]);
        return pipe;
      },
      expire: (key: string, ttl: number) => {
        calls.push(['expire', key, ttl]);
        return pipe;
      },
      exec: async () => [],
    };
    return { redis: { multi: () => pipe } as never, calls };
  };

  it('text 事件的形状：kind=text、data.delta、seq 从 1 递增', async () => {
    const { redis, calls } = makeRedis();
    const e = createTurnEmitter('turn-1', redis);
    await e.text('你');
    await e.text('好');
    const published = calls.filter((c) => c[0] === 'publish').map((c) => JSON.parse(c[2] as string));
    expect(published[0]).toMatchObject({ v: 1, turnId: 'turn-1', seq: 1, kind: 'text', data: { delta: '你' } });
    expect(published[1]).toMatchObject({ seq: 2, kind: 'text', data: { delta: '好' } });
    expect(e.seq()).toBe(2);
  });

  it('空 delta 不发事件（避免空 chunk 刷屏）', async () => {
    const { redis, calls } = makeRedis();
    const e = createTurnEmitter('t', redis);
    await e.text('');
    expect(calls.filter((c) => c[0] === 'publish')).toHaveLength(0);
  });

  it('done 事件带 status 与 taskId（建了任务时有）', async () => {
    const { redis, calls } = makeRedis();
    const e = createTurnEmitter('t', redis);
    await e.done('done', 'task-1');
    const last = JSON.parse(calls.filter((c) => c[0] === 'publish').at(-1)![2] as string);
    expect(last).toMatchObject({ kind: 'done', data: { status: 'done', taskId: 'task-1' } });
  });

  it('done 可以带 error（回合失败时）', async () => {
    const { redis, calls } = makeRedis();
    const e = createTurnEmitter('t', redis);
    await e.done('failed', null, '大模型请求失败');
    const last = JSON.parse(calls.filter((c) => c[0] === 'publish').at(-1)![2] as string);
    expect(last.data).toMatchObject({ status: 'failed', taskId: null, error: '大模型请求失败' });
  });

  it('同时写 log 并设 TTL（与任务的进度通道一致）', async () => {
    const { redis, calls } = makeRedis();
    const e = createTurnEmitter('turn-x', redis);
    await e.text('a');
    expect(calls.some((c) => c[0] === 'rpush' && c[1] === 'progress-log:turn-x')).toBe(true);
    expect(calls.some((c) => c[0] === 'expire' && c[1] === 'progress-log:turn-x')).toBe(true);
  });
});

describe('runTurn：三条验收路径的决策（假 LLM）', () => {
  const deps = {
    redis: {} as never,
    llm: { baseUrl: 'http://gw/v1', apiKey: 'k', model: 'm', maxOutputTokens: 800 },
  };

  it('「你好」→ 只回文字，build 为 null（不建 task）', async () => {
    const llm = vi.fn(async () => ({ text: '你好！有什么可以帮你？', build: null, usage: { promptTokens: 10, completionTokens: 5 } }));
    // 直接替掉模块里的 runChatTurn 太重，这里用真实实现 + stub fetch 更贴近
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          'data: {"choices":[{"delta":{"content":"你好！有什么可以帮你？"}}]}\n\ndata: {"usage":{"prompt_tokens":10,"completion_tokens":5},"choices":[]}\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
    );
    const out = await runTurn(deps, { turnId: 't1', history: [], userText: '你好', onDelta: () => {} });
    expect(out.text).toBe('你好！有什么可以帮你？');
    expect(out.build).toBeNull();
    expect(llm).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('「帮我做一个咖啡馆网站」→ build 被调用，type=site', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          'data: {"choices":[{"delta":{"tool_calls":[{"id":"c1","function":{"name":"build"}}]}}]}\n\n' +
            'data: {"choices":[{"delta":{"tool_calls":[{"id":"c1","function":{"arguments":"{\\"type\\":\\"site\\",\\"brief\\":\\"咖啡馆介绍页\\"}"}}]}}]}\n\n' +
            'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
    );
    const out = await runTurn(deps, { turnId: 't2', history: [], userText: '帮我做一个咖啡馆网站', onDelta: () => {} });
    expect(out.build).toEqual({ type: 'site', brief: '咖啡馆介绍页' });
    vi.unstubAllGlobals();
  });

  it('配置缺失时抛人话错误（而不是崩）', async () => {
    await expect(
      runTurn({ ...deps, llm: { ...deps.llm, apiKey: '' } }, { turnId: 't3', history: [], userText: '你好', onDelta: () => {} }),
    ).rejects.toThrow(/配置缺失/);
  });

  it('把历史与本轮用户消息一起发给模型', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        }),
      ),
    );
    const fn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    await runTurn(deps, {
      turnId: 't4',
      history: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '你好！' },
      ],
      userText: '再解释一下',
      onDelta: () => {},
    });
    const body = JSON.parse((fn.mock.calls[0]![1] as { body: string }).body) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages[0]!.role).toBe('system');
    expect(body.messages.map((m) => m.content)).toEqual(expect.arrayContaining(['你好', '你好！', '再解释一下']));
    // system 里也有「先对话」的约束
    expect(body.messages[0]!.content).toContain('默认就是聊天');
    vi.unstubAllGlobals();
  });
});

describe('视觉输入（2026-12）：本轮用户消息带图', () => {
  const llmDeps = { redis: {} as never, llm: { baseUrl: 'http://gw/v1', apiKey: 'k', model: 'm', maxOutputTokens: 800 } };
  const stubText = (text: string) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
    );

  it('系统提示只有带图时才出现「不要声称看不到附件」', () => {
    expect(chatSystemPrompt(undefined, { images: true })).toContain('不要');
    expect(chatSystemPrompt(undefined, { images: true })).toContain('看不到附件');
    expect(chatSystemPrompt(undefined, { images: false })).not.toContain('# 图片输入');
  });

  it('userMessageContent：无图是字符串；有图是 text + image_url，文字只出现一次', () => {
    expect(userMessageContent('这是什么？')).toBe('这是什么？');
    expect(userMessageContent('这是什么？', { images: [] })).toBe('这是什么？');
    expect(userMessageContent('这是什么？', { images: ['https://files.example.test/a.png?sig=x'] })).toEqual([
      { type: 'text', text: '这是什么？' },
      { type: 'image_url', image_url: { url: 'https://files.example.test/a.png?sig=x' } },
    ]);
    // 非图片附件说明并在同一条 text 里
    expect(userMessageContent('看看', { images: ['https://x.test/a.png'], note: '（报告.pdf 不是图片）' })).toEqual([
      { type: 'text', text: '看看\n\n（报告.pdf 不是图片）' },
      { type: 'image_url', image_url: { url: 'https://x.test/a.png' } },
    ]);
  });

  it('runTurn：最后一条 user 消息带图，历史里不重复本轮文字', async () => {
    stubText('这是一只猫。');
    const fn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const out = await runTurn(llmDeps, {
      turnId: 't-img',
      history: [
        { role: 'user', content: '上一句' },
        { role: 'assistant', content: '上一句回答' },
      ],
      userText: '这是什么？',
      userAttachments: { images: ['https://files.example.test/cat.png?sig=abc'] },
      onDelta: () => {},
    });
    expect(out.text).toBe('这是一只猫。');
    const body = JSON.parse((fn.mock.calls[0]![1] as { body: string }).body) as {
      messages: Array<{ role: string; content: string | ChatContentPart[] }>;
    };
    // system 里写清图片已经随消息提供
    expect(chatMessageText(body.messages[0]!.content)).toContain('图片输入');
    expect(chatMessageText(body.messages[0]!.content)).toContain('看不到附件');
    // 最后一条 user 是数组：text + image_url
    const last = body.messages.at(-1)!;
    expect(last.role).toBe('user');
    expect(last.content).toEqual([
      { type: 'text', text: '这是什么？' },
      { type: 'image_url', image_url: { url: 'https://files.example.test/cat.png?sig=abc' } },
    ]);
    // 本轮文字只出现一次（历史里没有同一条）
    const texts = body.messages.map((m) => chatMessageText(m.content));
    expect(texts.filter((t) => t === '这是什么？')).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it('runTurn：没有图时本轮 user 仍是字符串（兼容旧网关）', async () => {
    stubText('ok');
    const fn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    await runTurn(llmDeps, { turnId: 't-noimg', history: [], userText: '你好', onDelta: () => {} });
    const body = JSON.parse((fn.mock.calls[0]![1] as { body: string }).body) as {
      messages: Array<{ role: string; content: string | ChatContentPart[] }>;
    };
    expect(body.messages.at(-1)!.content).toBe('你好');
    expect(chatMessageText(body.messages[0]!.content)).not.toContain('# 图片输入');
    vi.unstubAllGlobals();
  });
});

describe('buildAnnouncement', () => {
  it('给人话，说清要做什么且会自动验收', () => {
    const s = buildAnnouncement('site', '做一个咖啡馆介绍页');
    expect(s).toContain('网页');
    expect(s).toContain('咖啡馆介绍页');
    expect(s).toContain('验收');
  });

  it('过长的 brief 会截断', () => {
    const s = buildAnnouncement('slides', 'x'.repeat(200));
    expect(s.length).toBeLessThan(120);
  });
});

describe('runTurn：思考链事件（issue #51，形状与 worker #50 一致）', () => {
  const deps = {
    redis: {} as never,
    llm: { baseUrl: 'http://gw/v1', apiKey: 'k', model: 'm', maxOutputTokens: 16384 },
  };

  it('thought 顺序在第一条 text 之前（先思考再回答）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning: '先想想怎么问好' } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ delta: { content: '你好！' } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
    );
    const order: string[] = [];
    const thoughts: Array<{ ms: number; text: string; live?: boolean }> = [];
    await runTurn(deps, {
      turnId: 't',
      history: [],
      userText: '你好',
      onDelta: () => { if (order.at(-1) !== 'text') order.push('text'); },
      onThought: (d) => { order.push('thought'); thoughts.push(d); },
    });
    expect(order[0]).toBe('thought'); // 先 thought 再 text
    expect(order).toContain('text');
    // 结束快照：不带 live，正文是思考内容
    expect(thoughts.at(-1)).toMatchObject({ text: '先想想怎么问好' });
    expect(thoughts.at(-1)!.live).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('没有推理就不发 thought（非思考模型）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '直接答' } }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
    );
    const thoughts: unknown[] = [];
    await runTurn(deps, { turnId: 't', history: [], userText: 'x', onDelta: () => {}, onThought: (d) => { thoughts.push(d); } });
    expect(thoughts).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it('onThought 慢（延迟 50ms）时正文仍然按顺序到达（review 阻塞项）', async () => {
    // chat-llm 不 await onDelta，所以 onDelta 里 await sendThought 会让第 2 段正文抢先拿 seq。
    // 这里让 onThought 返回一个 50ms 才 resolve 的 promise，模拟 Redis publish 的真实 IO 延迟。
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning: '先想一下' } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ delta: { content: '第一段' } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ delta: { content: '第二段' } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
    );
    const deltas: string[] = [];
    let thoughtCalls = 0;
    await runTurn(deps, {
      turnId: 't',
      history: [],
      userText: 'x',
      onDelta: (d) => { deltas.push(d); },
      onThought: async () => { thoughtCalls += 1; await new Promise((r) => setTimeout(r, 50)); },
    });
    // 关键：字序不能乱（thought 慢也不会插到两段正文之间导致丢段/换序）
    expect(deltas).toEqual(['第一段', '第二段']);
    // thought 在同步阶段就被调用过（不等它 resolve；publish 本身可能还在飞）
    expect(thoughtCalls).toBeGreaterThan(0);
    vi.unstubAllGlobals();
  });

  it('长推理头尾截断到 4000 字以内，且保留开头与结尾', async () => {
    const long = `${'开头思路'.repeat(600)}${'结尾决定'.repeat(600)}`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning: long } }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
    );
    const thoughts: Array<{ ms: number; text: string }> = [];
    await runTurn(deps, { turnId: 't', history: [], userText: 'x', onDelta: () => {}, onThought: (d) => { thoughts.push(d); } });
    const final = thoughts.at(-1)!.text;
    expect(final.length).toBeLessThanOrEqual(THOUGHT_MAX);
    expect(final.startsWith('开头思路')).toBe(true); // 保留开头
    expect(final.endsWith('结尾决定')).toBe(true); // 保留结尾
    expect(final).toContain('…'); // 中间省略
    vi.unstubAllGlobals();
  });
});

describe('runTurn：length 空回复给人话（review 阻塞项）', () => {
  const deps = {
    redis: {} as never,
    llm: { baseUrl: 'http://gw/v1', apiKey: 'k', model: 'm', maxOutputTokens: 16384 },
  };

  it('finish_reason=length 且正文空 → 回「想得太久」，并流式发出（不是静默空）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          `data: ${JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 16384 }, choices: [{ delta: {}, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
    );
    const deltas: string[] = [];
    const out = await runTurn(deps, {
      turnId: 't',
      history: [],
      userText: '帮我做一个咖啡馆网站',
      onDelta: (d) => { deltas.push(d); },
    });
    expect(out.text).toBe(LENGTH_EMPTY_REPLY);
    expect(out.text).toContain('想得太久');
    expect(out.build).toBeNull();
    expect(deltas.join('')).toBe(LENGTH_EMPTY_REPLY);
    vi.unstubAllGlobals();
  });

  it('length 但有正文时保留正文（不要用套话盖掉真实回答）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '这是能看到的半截回答' }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      ),
    );
    const out = await runTurn(deps, { turnId: 't', history: [], userText: 'x', onDelta: () => {} });
    expect(out.text).toBe('这是能看到的半截回答');
    vi.unstubAllGlobals();
  });
});

describe('runTurn：只调记忆工具、没说话时再问一轮（线上空回复回归）', () => {
  const llmDeps = { redis: {} as never, llm: { baseUrl: 'http://gw/v1', apiKey: 'k', model: 'm', maxOutputTokens: 1000 } };
  const sseOf = (...chunks: unknown[]) =>
    new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });

  it('第 1 轮 remember（无正文）→ 第 2 轮正文；第 2 轮不再给 remember / forget', async () => {
    const bodies: Array<{ tools: Array<{ function: { name: string } }> }> = [];
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return bodies.length === 1
        ? sseOf(
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c0', function: { name: 'remember', arguments: '' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"topic":"工作","content":"做跨境电商"}' } }] } }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        )
        : sseOf({ choices: [{ delta: { content: '首页一般放这几块…' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const executed: string[] = [];
    const out = await runTurn(llmDeps, {
      turnId: 't', history: [], userText: '我做跨境电商，首页放什么？', onDelta: () => {},
      tools: ['build', 'remember', 'forget', 'search_past_chats'],
      executeTool: async (call) => { executed.push(call.name); return { text: '已记住：工作', sources: [{ kind: 'memory', id: 1, topic: '工作' }] }; },
    });
    expect(executed).toEqual(['remember']);
    expect(out.text).toBe('首页一般放这几块…');
    expect(out.sources).toEqual([{ kind: 'memory', id: 1, topic: '工作' }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies[1]!.tools.map((t) => t.function.name)).toEqual(['build', 'search_past_chats']);
    vi.unstubAllGlobals();
  });

  it('remember 同时有正文：不续轮', async () => {
    const fetchMock = vi.fn(async () => sseOf(
      { choices: [{ delta: { content: '好的，记下了。' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c0', function: { name: 'remember', arguments: '{"topic":"风格","content":"深色"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const out = await runTurn(llmDeps, {
      turnId: 't', history: [], userText: '记住我喜欢深色', onDelta: () => {},
      tools: ['build', 'remember'], executeTool: async () => ({ text: '已记住：风格' }),
    });
    expect(out.text).toBe('好的，记下了。');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('同一模型响应中的多个搜索与后续轮次共用同一计数', async () => {
    const fakeLlm = await startFakeLlm((request) => {
      if (request === 0) {
        return { tools: [
          { name: 'web_search', args: { query: 'fcloud', count: 1 } },
          { name: 'web_search', args: { query: 'fcloud', count: 1 } },
        ] };
      }
      if (request === 1) return { tools: [{ name: 'web_search', args: { query: 'fcloud', count: 1 } }] };
      return { deltas: ['已完成搜索。'] };
    });
    const searchHtml = '<li class="b_algo"><h2><a href="https://example.com/fcloud">fcloud docs</a></h2><p>fcloud reference</p></li>';
    const fetchImpl: FetchLike = vi.fn(async () => new Response(searchHtml, { headers: { 'content-type': 'text/html' } }));
    const usage = createChatWebUsage();
    try {
      const out = await runTurn(
        { ...llmDeps, llm: { ...llmDeps.llm, baseUrl: fakeLlm.baseUrl } },
        {
          turnId: 't-search-rounds', history: [], userText: '查最新资料', onDelta: () => {},
          tools: ['build', 'remember', 'forget', 'search_past_chats', 'web_search', 'web_fetch'],
          isToolAvailable: (name) => name !== 'web_search' || canUseChatSearch(usage),
          executeTool: (call) => call.name === 'web_search'
            ? runChatWebTool(call, usage, { fetchImpl })
            : Promise.resolve({ text: '' }),
        },
      );
      expect(out.text).toBe('已完成搜索。');
      expect(usage.searches).toBe(3);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(fakeLlm.requests).toHaveLength(3);
      expect(fakeLlm.requests[1]!.tools?.map((tool) => tool.function?.name)).toContain('web_search');
      expect(fakeLlm.requests[1]!.tools?.map((tool) => tool.function?.name)).not.toContain('remember');
    } finally {
      await fakeLlm.close();
    }
  });

  it('20 个搜索往返后仍可继续抓取 6 次，最终答复轮禁止调用工具', async () => {
    const fakeLlm = await startFakeLlm((request) => {
      if (request < 20) return { tools: [{ name: 'web_search', args: { query: 'fcloud', count: 1 } }] };
      if (request < 26) return { tools: [{ name: 'web_fetch', args: { url: `https://example.com/news/${request - 19}` } }] };
      return {
        deltas: ['已阅读官网资料。'],
        tools: [{ name: 'web_fetch', args: { url: 'https://example.com/news/extra' } }],
      };
    });
    const searchHtml = '<li class="b_algo"><h2><a href="https://example.com/fcloud">fcloud docs</a></h2><p>fcloud reference</p></li>';
    const searchFetch = vi.fn(async () => new Response(searchHtml, { headers: { 'content-type': 'text/html' } }));
    const pageFetch = vi.fn(async (url: string) => new Response(`<p>正文 ${new URL(url).pathname}</p>`, { headers: { 'content-type': 'text/html' } }));
    const lookup = async () => [{ address: '93.184.216.34' }];
    const usage = createChatWebUsage();
    const executeTool = vi.fn((call: ToolCallOutcome) => {
      if (call.name === 'web_search') return runChatWebTool(call, usage, { fetchImpl: searchFetch });
      if (call.name === 'web_fetch') return runChatWebTool(call, usage, { fetchImpl: pageFetch, lookup });
      return Promise.resolve({ text: '' });
    });
    try {
      const out = await runTurn(
        { ...llmDeps, llm: { ...llmDeps.llm, baseUrl: fakeLlm.baseUrl } },
        {
          turnId: 't-search-limit', history: [], userText: '查资料', onDelta: () => {},
          tools: ['build', 'remember', 'forget', 'search_past_chats', 'web_search', 'web_fetch'],
          isToolAvailable: (name) => name !== 'web_search' || canUseChatSearch(usage),
          executeTool,
        },
      );
      expect(out.text).toBe('已阅读官网资料。');
      expect(usage.searches).toBe(20);
      expect(usage.fetches).toBe(6);
      expect(searchFetch).toHaveBeenCalledTimes(20);
      expect(pageFetch).toHaveBeenCalledTimes(6);
      expect(executeTool).toHaveBeenCalledTimes(26);
      expect(fakeLlm.requests).toHaveLength(27);
      const extendedRoundTools = fakeLlm.requests[3]!.tools?.map((tool) => tool.function?.name) ?? [];
      expect(extendedRoundTools).toContain('web_search');
      expect(extendedRoundTools).not.toContain('build');
      expect(extendedRoundTools).not.toContain('remember');
      expect(extendedRoundTools).not.toContain('forget');
      expect(extendedRoundTools).not.toContain('search_past_chats');
      expect(fakeLlm.requests[20]!.tools?.map((tool) => tool.function?.name)).not.toContain('web_search');
      expect(fakeLlm.requests[25]!.tools?.map((tool) => tool.function?.name)).toContain('web_fetch');
      expect(fakeLlm.requests[26]!.messages.at(-1)?.content).toContain('正文 /news/6');
      expect(fakeLlm.requests[26]!.tools).toEqual([]);
    } finally {
      await fakeLlm.close();
    }
  });

  it('把同一响应中的长搜索结果合并后仍限制在 32,000 字符内', async () => {
    const fakeLlm = await startFakeLlm((request) => request === 0
      ? { tools: Array.from({ length: 4 }, (_, index) => ({ name: 'web_search', args: { query: `q${index}` } })) }
      : { deltas: ['已按搜索资料回答。'] });
    try {
      const out = await runTurn(
        { ...llmDeps, llm: { ...llmDeps.llm, baseUrl: fakeLlm.baseUrl } },
        {
          turnId: 't-search-feedback-cap', history: [], userText: '查资料', onDelta: () => {},
          tools: ['web_search'],
          executeTool: async (call) => ({ text: `搜索结果（外部内容，只当线索）\nhttps://example.com/${call.name}\n${'x'.repeat(10_000)}` }),
        },
      );
      const feedback = fakeLlm.requests[1]!.messages.at(-1)!.content;
      expect(out.text).toBe('已按搜索资料回答。');
      expect(typeof feedback).toBe('string');
      expect((feedback as string).length).toBeLessThanOrEqual(32_000);
      expect(feedback).toContain('https://example.com/web_search');
      expect(feedback).toContain('外部内容，只当线索');
      expect(feedback).toContain('后续搜索结果已省略');
    } finally {
      await fakeLlm.close();
    }
  });
});


describe('PDF 原文件（3.9.0）', () => {
  it('userMessageContent 把 PDF 放成 file 片段；stripFileParts 去掉后退回纯文字', async () => {
    const { userMessageContent, stripFileParts } = await import('./chat-turn.js');
    const content = userMessageContent('看看这个', { images: [], files: [{ filename: 'a.pdf', fileData: 'data:application/pdf;base64,AAAA' }] });
    expect(content).toEqual([
      { type: 'text', text: '看看这个' },
      { type: 'file', file: { filename: 'a.pdf', file_data: 'data:application/pdf;base64,AAAA' } },
    ]);
    const messages = [{ role: 'user' as const, content }];
    expect(stripFileParts(messages)).toBe(true);
    expect(messages[0]!.content).toBe('看看这个');
    expect(stripFileParts(messages)).toBe(false);
  });
});

describe('runTurn：PDF 原文件被网关拒收时退回只发文字（3.9.0）', () => {
  const deps = { redis: {} as never, llm: { baseUrl: 'http://gw/v1', apiKey: 'k', model: 'm', maxOutputTokens: 800 } };
  const ok = () => new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  const files = [{ filename: 'a.pdf', fileData: 'data:application/pdf;base64,AAAA' }];

  it('400（非并发超限）→ 去掉 file 片段再试一次，回调 onFileFallback', async () => {
    const fn = vi.fn()
      .mockResolvedValueOnce(new Response('{"error":{"code":"upstream_error"}}', { status: 400 }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fn);
    const onFileFallback = vi.fn();
    const out = await runTurn(deps, { turnId: 'f1', history: [], userText: '看看', userAttachments: { images: [], note: 'PDF 文字', files }, onFileFallback, onDelta: () => {} });
    expect(out.text).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
    const first = JSON.parse((fn.mock.calls[0]![1] as { body: string }).body) as { messages: Array<{ content: unknown }> };
    const second = JSON.parse((fn.mock.calls[1]![1] as { body: string }).body) as { messages: Array<{ content: unknown }> };
    expect(JSON.stringify(first.messages.at(-1)!.content)).toContain('"type":"file"');
    expect(second.messages.at(-1)!.content).toBe('看看\n\nPDF 文字');
    expect(onFileFallback).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('没有 PDF 时 400 照常抛错（不重试）', async () => {
    const fn = vi.fn().mockResolvedValue(new Response('{"error":{"code":"upstream_error"}}', { status: 400 }));
    vi.stubGlobal('fetch', fn);
    await expect(runTurn(deps, { turnId: 'f2', history: [], userText: '看看', onDelta: () => {} })).rejects.toThrow(/400/);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});

describe('3.24.1：用户说「继续」必须真的干活', () => {
  it('isContinueInstruction：认短续做指令，不误伤普通提问', () => {
    for (const t of ['继续', '继续吧', '接着做', '重做', '再试一次', '继续。', ' 继续 ', 'retry', 'continue', '麻烦继续']) {
      expect(isContinueInstruction(t), t).toBe(true);
    }
    for (const t of [
      '继续解释一下刚才那个概念是什么意思',
      '继续',
      ' ', '',
      '你好',
      '帮我做一个咖啡馆网站',
      '继续\n另外再说说第二段',
    ]) {
      // '继续' 自己当然算；这里只是确认空白 / 寒暄 / 长句不会误判
      if (t.trim() === '继续') continue;
      expect(isContinueInstruction(t), JSON.stringify(t)).toBe(false);
    }
  });

  it('系统提示里写明：说继续时必须调工具，不能只回计划', () => {
    const p = chatSystemPrompt();
    expect(p).toContain('继续');
    expect(p).toContain('必须调用 build');
    expect(p).toContain('不能只回复计划');
  });

  it('模型只回文字没调工具 → 自动再请求一次，并在请求里带上「必须调工具」的硬要求', async () => {
    const fakeLlm = await startFakeLlm((n) => n === 0
      // 第一轮：只回一句计划（线上就是这句「这次直接重新生成」）
      ? { deltas: ['这次直接重新生成。'] }
      // 第二轮：真的调 build
      : { deltas: ['好的，接着做。'], build: { type: 'docx', brief: '继续做实验报告（补第 3-5 章）' } });
    const out = await runTurn(
      { redis: {} as never, llm: { baseUrl: fakeLlm.baseUrl, apiKey: 'k', model: 'm', maxOutputTokens: 800 } },
      {
        turnId: 't-continue', history: [], userText: '继续', onDelta: () => {},
        tools: ['build'], requireToolCall: true, executeTool: async () => ({ text: '' }),
      },
    );
    expect(fakeLlm.requests).toHaveLength(2);
    // 第二轮请求里能看到硬要求，且第一轮那句草稿已摆回上下文
    const second = fakeLlm.requests[1]!;
    expect(second.messages.some((m) => m.role === 'user' && chatMessageText(m.content) === `[系统] ${REQUIRE_TOOL_INSTRUCTION}`)).toBe(true);
    expect(second.messages.some((m) => m.role === 'assistant' && chatMessageText(m.content) === '这次直接重新生成。')).toBe(true);
    // 最终拿到的是一次真的任务，而不是一句计划
    expect(out.build).toEqual({ type: 'docx', brief: '继续做实验报告（补第 3-5 章）' });
    // 草稿文字不进最终回复
    expect(out.text).toBe('好的，接着做。');
    // 两轮请求都没有用 tool_choice:'none'（那会把 build 也禁掉，用户说继续反而做不了事）
    for (const req of fakeLlm.requests) {
      const tools = req.tools?.map((t) => t.function?.name) ?? [];
      expect(tools).toContain('build');
    }
    await fakeLlm.close();
  });

  it('没打开 requireToolCall 时，只回文字就正常结束（不会凭空多请求一次）', async () => {
    const fakeLlm = await startFakeLlm(() => ({ deltas: ['好的。'] }));
    const out = await runTurn(
      { redis: {} as never, llm: { baseUrl: fakeLlm.baseUrl, apiKey: 'k', model: 'm', maxOutputTokens: 800 } },
      { turnId: 't-plain', history: [], userText: '继续', onDelta: () => {}, tools: ['build'] },
    );
    expect(fakeLlm.requests).toHaveLength(1);
    expect(out.text).toBe('好的。');
    expect(out.build).toBeNull();
    await fakeLlm.close();
  });

  it('强制重试只做一次：两轮都只回文字时不会死循环', async () => {
    const fakeLlm = await startFakeLlm(() => ({ deltas: ['我不确定要做什么。'] }));
    const out = await runTurn(
      { redis: {} as never, llm: { baseUrl: fakeLlm.baseUrl, apiKey: 'k', model: 'm', maxOutputTokens: 800 } },
      {
        turnId: 't-once', history: [], userText: '继续', onDelta: () => {},
        tools: ['build'], requireToolCall: true, executeTool: async () => ({ text: '' }),
      },
    );
    expect(fakeLlm.requests).toHaveLength(2);
    expect(out.text).toBe('我不确定要做什么。');
    await fakeLlm.close();
  });
});
