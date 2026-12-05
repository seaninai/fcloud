import { describe, expect, it } from 'vitest';
import {
  collectUserTexts,
  compactInstruction,
  estimateMessagesTokens,
  estimateTokens,
  formatSummary,
  localSummary,
  microcompact,
  renderBoundary,
  splitByTurns,
  compactThreshold,
} from './compact.js';
import type { ChatMessage } from '../llm/types.js';

describe('estimateTokens', () => {
  it('中文按 1 字符 1 token，英文 4 字符 1 token', () => {
    expect(estimateTokens('你好')).toBe(2);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('')).toBe(0);
  });

  it('消息 token 计入 tool_calls 的 JSON 长度', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
    ];
    expect(estimateMessagesTokens(msgs)).toBeGreaterThan(estimateTokens('hi'));
  });

  it('阈值 = 窗口 - min(输出, 21000)', () => {
    expect(compactThreshold(200_000, 8_192)).toBe(200_000 - 8_192);
    expect(compactThreshold(200_000, 32_000)).toBe(200_000 - 21_000);
    expect(compactThreshold(300, 8_192)).toBe(256);
  });
});

describe('compactInstruction / formatSummary', () => {
  it('指令要求 9 段交接摘要且只输出文字', () => {
    const text = compactInstruction();
    expect(text).toContain('## 9. 下一步');
    expect(text).toContain('不要调用任何工具');
  });

  it('剥掉 analysis，只留 summary', () => {
    expect(formatSummary('<analysis>过程</analysis><summary>## 1. 结论</summary>')).toBe('## 1. 结论');
    expect(formatSummary('<analysis>过程</analysis><summary>x')).toBe('x');
    expect(formatSummary('没有标签就直接用')).toBe('没有标签就直接用');
  });
});

describe('splitByTurns', () => {
  const turn = (n: number): ChatMessage[] => [
    { role: 'user', content: `需求 ${n}` },
    { role: 'assistant', content: `回答 ${n}` },
  ];

  it('最近一轮永远保留，更早的进压缩区', () => {
    const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }, ...turn(1), ...turn(2), ...turn(3)];
    const { pinned, zone, kept } = splitByTurns(messages, { keepTokens: 1 });
    expect(pinned).toHaveLength(1);
    expect(zone.length).toBeGreaterThan(0);
    expect(kept.at(-2)?.content).toBe('需求 3');
  });

  it('预算足够时整段都保留', () => {
    const messages: ChatMessage[] = [...turn(1), ...turn(2)];
    const { zone, kept } = splitByTurns(messages, { keepTokens: 10_000 });
    expect(zone).toHaveLength(0);
    expect(kept).toHaveLength(4);
  });
});

describe('microcompact', () => {
  const makeToolMsgs = (n: number): ChatMessage[] => {
    const out: ChatMessage[] = [];
    for (let i = 1; i <= n; i++) {
      out.push({
        role: 'assistant',
        content: null,
        tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: `f${i}.txt` }) } }],
      });
      out.push({ role: 'tool', tool_call_id: `c${i}`, content: `结果内容 ${i} `.repeat(20) });
    }
    return out;
  };

  it('长时间运行时的非 tool 消息（system/user/assistant）不被折叠', () => {
    // 回归：microcompact 不能把 user/assistant 正文当成工具结果清掉
    const messages: ChatMessage[] = [
      { role: 'user', content: '用户的原话必须留着' },
      { role: 'assistant', content: '助手的结论也必须留着' },
      ...makeToolMsgs(3),
    ];
    microcompact(messages, { keepRecentTool: 1 });
    expect(messages[0]?.content).toBe('用户的原话必须留着');
    expect(messages[1]?.content).toBe('助手的结论也必须留着');
  });

  it('保留最近 N 条工具原文，更早的折成索引行（带工具名与目标）', () => {
    const messages: ChatMessage[] = makeToolMsgs(5);
    microcompact(messages, { keepRecentTool: 2 });
    const toolMsgs = messages.filter((m): m is Extract<ChatMessage, { role: 'tool' }> => m.role === 'tool');
    expect(toolMsgs).toHaveLength(5);
    expect(toolMsgs[0]?.content.startsWith('[索引] read_file f1.txt')).toBe(true);
    expect(toolMsgs[3]?.content).toContain('结果内容 4');
    expect(toolMsgs[4]?.content).toContain('结果内容 5');
  });

  it('保留 tool_call_id 配对（不产生悬空调用）', () => {
    const messages: ChatMessage[] = makeToolMsgs(3);
    microcompact(messages, { keepRecentTool: 0 });
    expect(messages.filter((m) => m.role === 'tool').map((m) => (m as { tool_call_id: string }).tool_call_id)).toEqual(['c1', 'c2', 'c3']);
  });

  it('幂等：已经是索引行的不重复折', () => {
    const messages: ChatMessage[] = makeToolMsgs(2);
    microcompact(messages, { keepRecentTool: 0 });
    const before = (messages[1] as { content: string }).content;
    expect(microcompact(messages, { keepRecentTool: 0 })).toBe(false);
    expect((messages[1] as { content: string }).content).toBe(before);
  });
});

describe('renderBoundary / collectUserTexts / localSummary', () => {
  it('边界消息带用户原话与摘要，且能被识别出来', () => {
    const content = renderBoundary({ summary: '## 1. 做了 A', userTexts: ['做一个番茄钟'] });
    expect(content.startsWith('[历史摘要]')).toBe(true);
    expect(content).toContain('【用户原话（原样保留）】');
    expect(content).toContain('做一个番茄钟');
    expect(content).toContain('## 1. 做了 A');
  });

  it('上一份边界里的用户原话会被继续带着走（不丢需求）', () => {
    const zone: ChatMessage[] = [
      { role: 'user', content: renderBoundary({ summary: 's1', userTexts: ['第一个需求'] }) },
      { role: 'user', content: '第二个需求' },
    ];
    expect(collectUserTexts(zone)).toEqual(['第一个需求', '第二个需求']);
  });

  it('本地兜底摘要列出做过的工具动作', () => {
    const zone: ChatMessage[] = [
      {
        role: 'assistant',
        content: '写好了',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{"path":"dist/index.html"}' } }],
      },
    ];
    const summary = localSummary(zone);
    expect(summary).toContain('调用 write_file dist/index.html');
    expect(summary).toContain('助手：写好了');
  });
});
