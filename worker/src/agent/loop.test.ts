import { describe, expect, it } from 'vitest';
import type { ProgressEvent } from '@fcloud/shared';
import { runAgent } from './loop.js';
import { createFakeLLM, createFakeSandbox } from '../test-support/fakes.js';

const collect = (arr: ProgressEvent[]) => (e: ProgressEvent): void => {
  arr.push(e);
};

describe('runAgent 工具调用循环', () => {
  it('工具结果会回填给模型，第二次请求能看到 tool 消息', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([
      { toolCalls: [{ id: 'c1', name: 'write_file', args: { path: 'dist/index.html', content: '<h1>hi</h1>' } }] },
      { content: '做好了' },
    ]);
    const events: ProgressEvent[] = [];
    const result = await runAgent({
      taskId: 't1',
      taskType: 'site',
      prompt: '做一个页面',
      sandbox,
      llm,
      onEvent: collect(events),
    });

    expect(result.stopReason).toBe('final');
    expect(result.summary).toBe('做好了');
    expect(sandbox.files.get('dist/index.html')).toBe('<h1>hi</h1>');
    expect(result.files).toEqual(['dist/index.html']);

    // 第二次请求：assistant(tool_calls) + tool 结果 都在
    const second = llm.requests[1];
    expect(second?.messages.some((m) => m.role === 'assistant' && m.tool_calls?.length === 1)).toBe(true);
    expect(second?.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'c1')).toBe(true);

    // 进度事件：有 step 和 tool，seq 从 1 递增，形状符合 CONTRACTS §5
    expect(events.filter((e) => e.kind === 'tool')).toHaveLength(1);
    const toolEvent = events.find((e) => e.kind === 'tool');
    expect(toolEvent?.data).toMatchObject({ name: 'write_file', ok: true });
    const seqs = events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs.keys()].map((i) => i + 1));
    expect(events.every((e) => e.v === 1 && e.taskId === 't1' && typeof e.ts === 'string')).toBe(true);
  });

  it('多轮工具调用会依次执行，dist 里多个文件都列出来', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([
      { toolCalls: [{ name: 'write_file', args: { path: 'dist/index.html', content: 'a' } }] },
      { toolCalls: [{ name: 'write_file', args: { path: 'dist/app.js', content: 'b' } }] },
      { content: 'done' },
    ]);
    const result = await runAgent({ taskId: 't2', taskType: 'site', prompt: 'p', sandbox, llm });
    expect(result.turns).toBe(3);
    expect(result.files).toEqual(['dist/app.js', 'dist/index.html']);
  });
});

describe('runAgent 轮数上限', () => {
  it('达到 maxTurns 后发一次不带 tools 的收尾请求', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([
      { toolCalls: [{ name: 'list_dir', args: { path: '/workspace' } }] },
      { toolCalls: [{ name: 'list_dir', args: { path: '/workspace' } }] },
      { content: '总结：没做出东西' },
    ]);
    const result = await runAgent({ taskId: 't3', taskType: 'site', prompt: 'p', sandbox, llm, maxTurns: 2 });
    expect(result.stopReason).toBe('max-turns');
    expect(result.turns).toBe(2);
    expect(result.summary).toContain('总结');
    // 第三次（收尾）请求不带 tools
    expect(llm.requests[2]?.toolNames).toEqual([]);
    // 收尾请求的最后一条消息含「不要再调用任何工具」
    const lastMsg = llm.requests[2]?.messages.at(-1);
    expect(lastMsg?.content).toContain('不要再调用任何工具');
  });

  it('token 上限耗尽也会收尾', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([
      { toolCalls: [{ name: 'list_dir', args: {} }], usage: { promptTokens: 800, completionTokens: 400 } },
      { content: '预算用完了，总结一下' },
    ]);
    const result = await runAgent({ taskId: 't4', taskType: 'site', prompt: 'p', sandbox, llm, maxTurns: 5, maxTokens: 1000 });
    expect(result.stopReason).toBe('token-budget');
    expect(result.turns).toBe(1);
    expect(result.summary).toContain('预算用完了');
  });
});

describe('runAgent 取消', () => {
  it('isCanceled 每轮检查：第二轮前取消就不再调用模型', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([{ toolCalls: [{ name: 'list_dir', args: {} }] }, { content: '不该出现' }]);
    let round = 0;
    const result = await runAgent({
      taskId: 't5',
      taskType: 'site',
      prompt: 'p',
      sandbox,
      llm,
      isCanceled: () => {
        round += 1;
        return round > 1; // 第一次检查 false，之后 true
      },
    });
    expect(result.stopReason).toBe('canceled');
    expect(result.summary).toBe('任务已取消。');
    expect(llm.requests).toHaveLength(1);
  });

  it('AbortSignal 已经 aborted 时一个请求都不发，且 stopReason 是 aborted（不是 canceled）', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([]);
    const controller = new AbortController();
    controller.abort();
    const result = await runAgent({ taskId: 't6', taskType: 'site', prompt: 'p', sandbox, llm, signal: controller.signal });
    // worker 自己中止 ≠ 用户取消：前者不写终态、留给 broker 重投（见 StopReason 注释）
    expect(result.stopReason).toBe('aborted');
    expect(llm.requests).toHaveLength(0);
  });

  it('cancelSignal 在模型请求中 abort：立刻打断 LLM，按 canceled 收尾', async () => {
    const sandbox = createFakeSandbox();
    const cancel = new AbortController();
    let requested = false;
    const llm = {
      requests: [] as unknown[],
      async complete(req: { signal?: AbortSignal }) {
        requested = true;
        return await new Promise((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
          setTimeout(() => cancel.abort(), 0);
        });
      },
    };
    const result = await runAgent({
      taskId: 't6b', taskType: 'site', prompt: 'p', sandbox,
      llm: llm as never, cancelSignal: cancel.signal,
    });
    expect(requested).toBe(true);
    expect(result.stopReason).toBe('canceled');
    expect(result.summary).toBe('任务已取消。');
  });
});

describe('runAgent 看门狗信号（2026-12 事故第 3 条的审查意见）', () => {
  it('watchdogSignal 已经 aborted 时一个请求都不发，stopReason 是 watchdog（不是 canceled）', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([]);
    const ctl = new AbortController();
    ctl.abort();
    const result = await runAgent({
      taskId: 't6c', taskType: 'site', prompt: 'p', sandbox, llm, watchdogSignal: ctl.signal,
    });
    // 看门狗既不是用户取消也不是 worker 退出：lifecycle 据此走重试 / 写 failed
    expect(result.stopReason).toBe('watchdog');
    expect(result.summary).toBe('任务运行时间过长，已中止。');
    expect(llm.requests).toHaveLength(0);
  });

  it('请求进行中 abort watchdogSignal：打断 LLM，按 watchdog 收尾而不是抛普通错误', async () => {
    const sandbox = createFakeSandbox();
    const ctl = new AbortController();
    let requested = false;
    const llm = {
      requests: [] as unknown[],
      async complete(req: { signal?: AbortSignal }) {
        requested = true;
        return await new Promise((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(Object.assign(new Error('watchdog'), { name: 'AbortError' })), { once: true });
          setTimeout(() => ctl.abort(), 0);
        });
      },
    };
    const result = await runAgent({
      taskId: 't6d', taskType: 'site', prompt: 'p', sandbox,
      llm: llm as never, watchdogSignal: ctl.signal,
    });
    expect(requested).toBe(true);
    expect(result.stopReason).toBe('watchdog');
    // 不能冒充用户取消：文案与 stopReason 都不一样
    expect(result.summary).not.toBe('任务已取消。');
  });
});

describe('runAgent 空回复与非法参数', () => {
  it('模型只调工具不回答时，靠轮数上限收尾', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([
      { toolCalls: [{ name: 'list_dir', args: {} }] },
      { toolCalls: [{ name: 'list_dir', args: {} }] },
      { content: '' },
    ]);
    const result = await runAgent({ taskId: 't7', taskType: 'site', prompt: 'p', sandbox, llm, maxTurns: 2 });
    expect(['empty-response', 'max-turns']).toContain(result.stopReason);
    expect(result.files).toEqual([]);
  });

  it('工具参数不是合法 JSON 时工具不执行，错误回给模型', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([
      { toolCalls: [{ name: 'write_file', args: {}, rawArguments: '{path: broken}' }] },
      { content: 'ok' },
    ]);
    const result = await runAgent({
      taskId: 't8',
      taskType: 'site',
      prompt: 'p',
      sandbox,
      llm,
      onEvent: () => undefined,
    });
    expect(result.stopReason).toBe('final');
    const toolMsg = llm.requests[1]?.messages.find((m) => m.role === 'tool');
    expect(String(toolMsg?.content)).toContain('ARGS_INVALID_JSON');
    expect(sandbox.files.size).toBe(0);
  });
});

describe('runAgent 过程时间线（与桌面端一致）', () => {
  it('有推理时每轮发一条 thought（带耗时与正文），工具事件带 target', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([
      { reasoning: '先写首页，再检查。', toolCalls: [{ name: 'write_file', args: { path: 'dist/index.html', content: 'x' } }] },
      { content: '做好了' },
    ]);
    const events: ProgressEvent[] = [];
    await runAgent({ taskId: 't9', taskType: 'site', prompt: 'p', sandbox, llm, onEvent: collect(events) });
    const thoughts = events.filter((e) => e.kind === 'thought');
    expect(thoughts).toHaveLength(1); // 第二轮没有推理就不发
    expect(thoughts[0]?.data).toMatchObject({ text: '先写首页，再检查。' });
    expect(typeof (thoughts[0]?.data as { ms: number }).ms).toBe('number');
    const tool = events.find((e) => e.kind === 'tool');
    expect(tool?.data).toMatchObject({ name: 'write_file', target: 'dist/index.html' });
    // thought 在该轮的工具事件之前；工具参数生成时有「生成工具调用 X」步骤（前端显示 Writing X…）
    expect(events.indexOf(thoughts[0]!)).toBeLessThan(events.indexOf(tool!));
    const writing = events.find((e) => e.kind === 'step' && e.data.title === '生成工具调用 write_file');
    expect(writing).toBeDefined();
    expect(events.indexOf(thoughts[0]!)).toBeLessThan(events.indexOf(writing!));
  });
});

// ---------- issue #81：任务记忆（工程笔记 + 交接摘要） ----------
describe('runAgent 任务记忆（#81）', () => {
  const NOTES = [
    '## 做了什么',
    '做了番茄钟首页。',
    '',
    '## 关键设计决定及原因',
    '用 localStorage 而不是后端，因为纯前端就够。',
    '',
    '## 试过但放弃的方案',
    'Canvas 画进度环在 390px 下发虚，改用 SVG。',
    '',
    '## 已知问题与下一步',
    '休息结束没有提示音。',
  ].join('\n');

  it('有 NOTES 时注入到本轮任务之前，并且要求先读完再动手', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([{ content: '改好了' }]);
    await runAgent({ taskId: 'n1', taskType: 'site', prompt: '把配色改成深色', sandbox, llm, notes: NOTES });

    const first = llm.requests[0]!.messages;
    const notesMsg = first.find((m) => m.role === 'user' && String(m.content).includes('【上一轮的工程笔记】'));
    expect(notesMsg).toBeDefined();
    expect(String(notesMsg?.content)).toContain('用 localStorage 而不是后端');
    expect(String(notesMsg?.content)).toContain('先读完它再动手');
    // 笔记必须在「本轮任务」之前：这样模型先读笔记，再看到这次要做什么
    const notesAt = first.indexOf(notesMsg!);
    const taskAt = first.findIndex((m) => m.role === 'user' && m.content === '把配色改成深色');
    expect(notesAt).toBeGreaterThan(0);
    expect(notesAt).toBeLessThan(taskAt);
    expect(first.at(-1)).toMatchObject({ role: 'user', content: '把配色改成深色' });
  });

  it('无 NOTES 时不注入（不会出现空的「上一轮笔记」消息）', async () => {
    for (const notes of [undefined, '', '   \n ']) {
      const sandbox = createFakeSandbox();
      const llm = createFakeLLM([{ content: 'ok' }]);
      await runAgent({ taskId: 'n2', taskType: 'site', prompt: '做一个页面', sandbox, llm, notes });
      const msgs = llm.requests[0]!.messages;
      expect(msgs.some((m) => String(m.content ?? '').includes('上一轮的工程笔记'))).toBe(false);
      // 只有 system + 本轮 user 两条
      expect(msgs).toHaveLength(2);
    }
  });

  it('有 handoff 时也注入，且与 notes 各自成条（顺序：笔记 → 交接摘要 → 本轮任务）', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([{ content: 'ok' }]);
    await runAgent({
      taskId: 'n3',
      taskType: 'site',
      prompt: '继续',
      sandbox,
      llm,
      notes: NOTES,
      handoff: '## 1. 主要请求与意图\n做到第二步了。',
    });
    const msgs = llm.requests[0]!.messages;
    expect(msgs[0]?.role).toBe('system');
    expect(msgs.some((m) => String(m.content ?? '').includes('【上一轮的工程笔记】'))).toBe(true);
    expect(msgs.some((m) => String(m.content ?? '').includes('【上一轮任务的交接摘要】'))).toBe(true);
    expect(msgs.at(-1)).toMatchObject({ role: 'user', content: '继续' });
  });

  it('没有触发压缩时结果里没有 handoff 字段', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([{ content: 'ok' }]);
    const result = await runAgent({ taskId: 'n4', taskType: 'site', prompt: 'p', sandbox, llm });
    expect(result.handoff).toBeUndefined();
  });

  it('上下文压缩后结果里带上那份摘要（供下一个任务使用）', async () => {
    const sandbox = createFakeSandbox();
    // 用短 systemPrompt + 大工具结果，让「第 2 轮开始」时才越过阈值：
    // 否则系统提示词本身（约两千字）第一轮就超线，压缩会先吃掉一条脚本回复。
    const llm = createFakeLLM([
      // 第 1 轮：一次写大文件的工具调用，把历史撑过阈值
      { toolCalls: [{ name: 'write_file', args: { path: 'dist/index.html', content: 'x'.repeat(4000) } }] },
      // 第 2 轮开头的压缩摘要请求
      { content: '<summary>## 1. 主要请求与意图\n做一个页面并已写出首页。\n## 9. 下一步\n加样式。</summary>' },
      // 第 2 轮正式请求：收尾
      { content: '完成' },
    ]);
    const result = await runAgent({
      taskId: 'n5',
      taskType: 'site',
      prompt: '做一个页面',
      sandbox,
      llm,
      systemPrompt: '你是助手。',
      contextWindow: 600,
      maxOutputTokens: 100,
    });
    expect(result.stopReason).toBe('final');
    expect(result.handoff).toBeDefined();
    expect(result.handoff).toContain('做一个页面并已写出首页');
    // <summary> 标签不能被当成摘要内容存下来
    expect(result.handoff).not.toContain('<summary>');
    // 边界消息里不该混进用户原话块
    expect(result.handoff).not.toContain('【用户原话');
    // 压缩那一次请求确实带上了 upload 指令（9 段交接摘要）
    expect(llm.requests[1]?.messages.at(-1)?.content).toContain('交接摘要');
  });
});

describe('工具图片（3.10.0）', () => {
  it('attachToolImages：旧图换成占位，新图追加在最后；每轮最多 6 张', async () => {
    const { attachToolImages } = await import('./loop.js');
    const img = (n: number) => ({ label: `图${n}`, url: `data:image/jpeg;base64,${n}` });
    const messages: import('../llm/types.js').ChatMessage[] = [{ role: 'system', content: 's' }, { role: 'user', content: '做网站' }];
    attachToolImages(messages, [img(1)]);
    expect(Array.isArray(messages[2]!.content)).toBe(true);
    attachToolImages(messages, Array.from({ length: 8 }, (_, i) => img(i + 2)));
    expect(typeof messages[2]!.content).toBe('string');
    expect(String(messages[2]!.content)).toContain('已省略');
    const last = messages.at(-1)!.content as Array<{ type: string; text?: string }>;
    expect(last.filter((p) => p.type === 'image_url')).toHaveLength(6);
    expect(last[0]!.text).toContain('另有 2 张');
  });
});

describe('runAgent：工具返回图片（3.10.0）', () => {
  it('图片消息排在本轮所有 tool 消息之后，下一次请求能看到', async () => {
    const requests: Array<import('../llm/types.js').ChatMessage[]> = [];
    let n = 0;
    const llm: import('../llm/types.js').LLMClient = {
      async complete(req) {
        requests.push(structuredClone(req.messages));
        n += 1;
        if (n === 1) {
          return {
            content: '', finishReason: 'tool_calls', usage: { promptTokens: 1, completionTokens: 1 },
            toolCalls: [
              { id: 'a', type: 'function', function: { name: 'look', arguments: '{}' } },
              { id: 'b', type: 'function', function: { name: 'look', arguments: '{}' } },
            ],
          };
        }
        return { content: '完成', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1 } };
      },
    };
    const look = {
      schema: { type: 'function' as const, function: { name: 'look', description: 'x', parameters: { type: 'object', properties: {} } } },
      async run() { return { ok: true, summary: 'look', content: '{"ok":true}', images: [{ label: 'p.png', url: 'data:image/png;base64,AA' }] }; },
    };
    await runAgent({ taskId: 'img', taskType: 'site', prompt: '看图', sandbox: createFakeSandbox(), llm, tools: [look] });
    const second = requests[1]!;
    const roles = second.map((m) => m.role);
    expect(roles.slice(-4)).toEqual(['assistant', 'tool', 'tool', 'user']);
    const parts = second.at(-1)!.content as Array<{ type: string }>;
    expect(parts.filter((p) => p.type === 'image_url')).toHaveLength(2);
  });
});

describe('runAgent：看图次数上限（3.10.1）', () => {
  it('超过 MAX_IMAGE_VIEWS_PER_RUN 次的 view_image 直接拒绝，不执行', async () => {
    const { MAX_IMAGE_VIEWS_PER_RUN } = await import('./loop.js');
    let n = 0;
    let runs = 0;
    const llm: import('../llm/types.js').LLMClient = {
      async complete() {
        n += 1;
        if (n <= MAX_IMAGE_VIEWS_PER_RUN + 2) {
          return { content: '', finishReason: 'tool_calls', usage: { promptTokens: 1, completionTokens: 1 },
            toolCalls: [{ id: `c${n}`, type: 'function', function: { name: 'view_image', arguments: '{"paths":["a.png"]}' } }] };
        }
        return { content: '完成', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1 } };
      },
    };
    const viewImage = {
      schema: { type: 'function' as const, function: { name: 'view_image', description: 'x', parameters: { type: 'object', properties: {} } } },
      async run() { runs += 1; return { ok: true, summary: 'v', content: '{}', images: [{ label: 'a', url: 'data:image/png;base64,AA' }] }; },
    };
    const out = await runAgent({ taskId: 'cap', taskType: 'site', prompt: 'x', sandbox: createFakeSandbox(), llm, tools: [viewImage] });
    expect(runs).toBe(MAX_IMAGE_VIEWS_PER_RUN);
    expect(out.stopReason).toBe('final');
  });
});
