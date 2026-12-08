// 对话历史预算的单测（issue #74）。
// 纯逻辑：不碰 MySQL / Redis / 网络，也不调模型（摘要必须是确定性的）。
import { describe, expect, it } from 'vitest';
import {
    DEFAULT_CONTEXT_WINDOW,
    DEFAULT_HISTORY_BUDGET_RATIO,
    HISTORY_SUMMARY_HEAD,
    MAX_USER_MESSAGE_CHARS,
    SUMMARY_MAX_CHARS,
    SUMMARY_TASK_LINE_CHARS,
    SUMMARY_USER_TEXT_CHARS,
    budgetHistory,
    clipUserMessage,
    deterministicSummary,
    estimateMessagesTokens,
    estimateTokens,
    historyBudget,
    type BudgetedInput,
} from './history-budget.js';
import { chatMessageText } from './chat-llm.js';

/** 造一段会话：每轮 user + assistant，可指定每句字数。 */
function conversation(rounds: number, charsPerMessage = 20): BudgetedInput[] {
  const out: BudgetedInput[] = [];
  for (let i = 1; i <= rounds; i++) {
    out.push({ role: 'user', content: `第${i}轮用户：${'问题'.repeat(Math.ceil(charsPerMessage / 2))}`, kind: 'user-text' });
    out.push({ role: 'assistant', content: `第${i}轮回复：${'答案'.repeat(Math.ceil(charsPerMessage / 2))}`, kind: 'assistant-text' });
  }
  return out;
}

describe('estimateTokens：与 worker compact.ts 同口径', () => {
  it('中文 1 字 1 token、英文 4 字符 1 token、空串 0', () => {
    expect(estimateTokens('你好')).toBe(2);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('')).toBe(0);
    // 混排：4 个中文 + 4 个英文 = 4 + 1
    expect(estimateTokens('中文测试abcd')).toBe(5);
  });

  it('合计 = 逐条相加', () => {
    expect(estimateMessagesTokens([{ content: '你好' }, { content: 'abcd' }])).toBe(3);
    expect(estimateMessagesTokens([])).toBe(0);
  });
});

describe('historyBudget：上下文窗口的一半，可配且非法值回退默认', () => {
  it('默认 200k × 0.5 = 100k', () => {
    expect(historyBudget()).toBe(100_000);
    expect(historyBudget(DEFAULT_CONTEXT_WINDOW, DEFAULT_HISTORY_BUDGET_RATIO)).toBe(DEFAULT_CONTEXT_WINDOW / 2);
  });

  it('窗口 / 比例可配', () => {
    expect(historyBudget(32_000, 0.25)).toBe(8_000);
    expect(historyBudget(1_000, 1)).toBe(1_000);
  });

  it('非法值回退默认（不产生 0 或负数）', () => {
    expect(historyBudget(0, 0.5)).toBe(100_000);
    expect(historyBudget(-1, 0.5)).toBe(100_000);
    expect(historyBudget(Number.NaN, 0.5)).toBe(100_000);
    expect(historyBudget(HISTORY_SUMMARY_HEAD.length, 0)).toBe(3); // 窗口 6（'[历史摘要]' 6 字符）× 0.5 = 3
    expect(historyBudget(100_000, 0)).toBe(50_000); // 比例 0 当作默认 0.5
    expect(historyBudget(100_000, 2)).toBe(50_000); // 比例 >1 当作默认 0.5
    expect(historyBudget(1, 0.5)).toBeGreaterThanOrEqual(1);
  });
});

describe('短会话原样保留（issue #74 测试要求 1）', () => {
  it('远低于预算时：一条不丢、不加摘要、顺序不变', () => {
    const entries = conversation(3, 20);
    const result = budgetHistory(entries, { budgetTokens: 100_000 });
    expect(result.dropped).toBe(0);
    expect(result.summary).toBeNull();
    expect(result.messages).toEqual(entries.map((e) => ({ role: e.role, content: e.content })));
    expect(result.messages[0]!.role).toBe('user');
    expect(result.tokensBefore).toBe(result.tokensAfter);
  });

  it('空历史：返回空、不产摘要', () => {
    const result = budgetHistory([], { budgetTokens: 100_000 });
    expect(result.messages).toEqual([]);
    expect(result.dropped).toBe(0);
    expect(result.summary).toBeNull();
    expect(result.tokensAfter).toBe(0);
  });
});

describe('长会话截断 + 摘要消息 + 最近一轮一定保留（测试要求 2、3）', () => {
  const entries = conversation(200, 40); // 400 条消息
  const budgetTokens = 2_000;

  it('超出预算时截断，且第一条是摘要（role=user）', () => {
    const result = budgetHistory(entries, { budgetTokens });
    expect(result.dropped).toBeGreaterThan(0);
    expect(result.summary).not.toBeNull();
    expect(result.summary).toContain(HISTORY_SUMMARY_HEAD);
    expect(result.messages[0]).toEqual({ role: 'user', content: result.summary });
    // 摘要后面紧跟的必须是一条 user（按整轮切，不会出现孤立的 assistant 开头）
    expect(result.messages[1]!.role).toBe('user');
    // 确实变小了
    expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
  });

  it('最近一轮（最后一条用户消息及其之后）一定保留', () => {
    const result = budgetHistory(entries, { budgetTokens });
    const lastUser = entries[entries.length - 2]!; // 最后一轮是 user + assistant
    const lastAssistant = entries[entries.length - 1]!;
    expect(result.messages.at(-2)).toEqual({ role: 'user', content: lastUser.content });
    expect(result.messages.at(-1)).toEqual({ role: 'assistant', content: lastAssistant.content });
  });

  it('预算极小也保留最近一轮（不因为装不下就整段丢掉）', () => {
    const result = budgetHistory(entries, { budgetTokens: 1 });
    expect(result.messages.at(-2)).toEqual({ role: 'user', content: entries.at(-2)!.content });
    expect(result.messages.at(-1)).toEqual({ role: 'assistant', content: entries.at(-1)!.content });
    expect(result.messages[0]!.content).toContain(HISTORY_SUMMARY_HEAD);
  });

  it('保留区是最近的一段连续历史（不跳轮）', () => {
    const result = budgetHistory(entries, { budgetTokens });
    // 摘要之后、最后两条之前的那段必须是原样的连续切片
    const kept = result.messages.slice(1);
    const tail = entries.slice(entries.length - kept.length);
    expect(kept).toEqual(tail.map((e) => ({ role: e.role, content: e.content })));
    // 而且它从某轮的用户消息开始（不会从半轮中间开始）
    expect(kept[0]!.role).toBe('user');
  });

  it('摘要里带较早轮次里用户的原话前若干字（不是空摘要）', () => {
    const result = budgetHistory(entries, { budgetTokens });
    expect(result.summary).toContain('较早的用户消息');
    expect(result.summary).toContain('第1轮用户');
    // 单条只保留前 SUMMARY_USER_TEXT_CHARS 字
    const firstUser = entries[0]!.content.replace(/\s+/g, ' ').trim();
    if (firstUser.length > SUMMARY_USER_TEXT_CHARS) {
      expect(result.summary).not.toContain(firstUser);
    }
  });
});

describe('超长单条用户消息被截短而不是整条丢掉（测试要求 4）', () => {
    it('clipUserMessage：保留开头和结尾，中间标出省略字数', () => {
    const long = `${'开头'.repeat(600)}${'结尾'.repeat(600)}`; // 2400 字
    const clipped = clipUserMessage(long, 400);
    expect(clipped.length).toBeLessThanOrEqual(400);
    expect(clipped.startsWith('开头')).toBe(true);
    expect(clipped.endsWith('结尾')).toBe(true);
    expect(clipped).toContain('中间省略');
    expect(clipUserMessage('短消息', 400)).toBe('短消息');
  });

  it('预算裁完后，这条超长消息的内容仍然在历史里（没有被整条丢掉）', () => {
    const long = `第三轮贴了一段很长很长需求：${'细节'.repeat(5000)}记得结尾要写上「版本 2」`;
    const entries: BudgetedInput[] = [
      { role: 'user', content: '第一轮：做一个番茄钟', kind: 'user-text' },
      { role: 'assistant', content: '好的，做好了。', kind: 'assistant-text' },
      { role: 'user', content: long, kind: 'user-text' },
      { role: 'assistant', content: '收到，按你说的改。', kind: 'assistant-text' },
    ];
    const result = budgetHistory(entries, { budgetTokens: 500 });

    // 超长消息被保留下来（截短版），不是整条消失
    const longMsg = result.messages.find((m) => chatMessageText(m.content).includes('很长很长需求'));
    expect(longMsg).toBeDefined();
    const longText = chatMessageText(longMsg!.content);
    expect(longText.length).toBeLessThanOrEqual(MAX_USER_MESSAGE_CHARS);
    expect(longText).toContain('中间省略'); // 中间被截
    // 最近的回复也还在
    expect(result.messages.at(-1)).toEqual({ role: 'assistant', content: '收到，按你说的改。' });
    // 整体确实变小了（不是把超长原文原样发出去）
    expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
    expect(result.tokensBefore).toBeGreaterThan(4_000);
  });

  it('最近一轮本身就是超长消息：截短到预算内，而不是整条丢掉或超预算发出去', () => {
    const long = `请按这些要求改：${'细节'.repeat(4000)}最后一条要求：把标题改成「冬夜」`;
    const result = budgetHistory(
      [
        { role: 'user', content: '第一轮：做一个番茄钟', kind: 'user-text' },
        { role: 'assistant', content: '好的，做好了。', kind: 'assistant-text' },
        { role: 'user', content: long, kind: 'user-text' },
      ],
      { budgetTokens: 1_000 },
    );

    // 最近这条还在，且被截短（开头 + 结尾保留）
    const kept = result.messages.at(-1)!;
    expect(kept).toEqual({ role: 'user', content: expect.stringContaining('冬夜') });
    expect(kept.content).toContain('请按这些要求改');
    expect(kept.content).toContain('中间省略');
    // 截断后的整体不再超预算
    expect(result.tokensAfter).toBeLessThanOrEqual(1_000);
    expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
  });
});

describe('摘要本身有上限，且只列事实（不调模型）', () => {
  it('摘要总长不超过上限，超了标出省略', () => {
    const many: BudgetedInput[] = Array.from({ length: 400 }, (_, i) => ({
      role: 'assistant' as const,
      content: `任务 ${i}：${'总结'.repeat(50)}`,
      kind: 'task-summary' as const,
    }));
    // 任务段先占位、超长时走「头 + 省略标记」兜底
    const summary = deterministicSummary(many, { maxChars: 300 });
    expect(summary.length).toBeLessThanOrEqual(400);
    expect(summary).toContain('摘要已省略');
    // 默认上限下也不会无限长
    expect(deterministicSummary(many).length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS + 60);
    // 用户行按剩余空间铺，铺不下就停（不会把所有用户原话都塞进去）
    const users: BudgetedInput[] = Array.from({ length: 500 }, (_, i) => ({
      role: 'user' as const,
      content: `第${i}轮：${'原话'.repeat(40)}`,
      kind: 'user-text' as const,
    }));
    expect(deterministicSummary(users, { maxChars: 200 }).length).toBeLessThanOrEqual(260);
  });

  it('任务结果单独成行（task_result.summary），assistant 的普通回复不进摘要', () => {
    const summary = deterministicSummary([
      { role: 'user', content: '做一个咖啡馆页', kind: 'user-text' },
      { role: 'assistant', content: '好的我来做', kind: 'assistant-text' },
      { role: 'assistant', content: '咖啡馆页做好了，深色主题，含菜单。', kind: 'task-summary' },
    ]);
    expect(summary).toContain('任务结果：咖啡馆页做好了');
    expect(summary).toContain('用户：做一个咖啡馆页');
    expect(summary).not.toContain('好的我来做'); // assistant 的话不占摘要
  });

  it('任务结果过长时只留一行前 N 字', () => {
    const summary = deterministicSummary([
      { role: 'assistant', content: `${'总结'.repeat(200)}`, kind: 'task-summary' },
    ]);
    const line = summary.split('\n').find((l) => l.startsWith('- 任务结果：'))!;
    expect(line.length).toBeLessThanOrEqual(SUMMARY_TASK_LINE_CHARS + 20); // 前缀 + 截断号
  });

  it('全是 assistant 消息时摘要也不会崩（只剩抬头）', () => {
    const summary = deterministicSummary([{ role: 'assistant', content: '你好', kind: 'assistant-text' }]);
    expect(summary).toContain(HISTORY_SUMMARY_HEAD);
    expect(summary.split('\n').length).toBeGreaterThan(0);
  });
});

describe('issue #74 验收：200 轮会话的截断前后对比', () => {
  it('200 轮（400 条消息）在默认预算（100k）内被截断，且摘要 + 最近若干轮进上下文', () => {
    // 每轮：用户 200 字 + 助手 300 字，外加每 10 轮一个任务结果（模拟真实会话）
    const entries: BudgetedInput[] = [];
    for (let i = 1; i <= 200; i++) {
      entries.push({ role: 'user', content: `第${i}轮：${'需求描述'.repeat(50)}`, kind: 'user-text' });
      entries.push({ role: 'assistant', content: `第${i}轮回复：${'回答内容'.repeat(75)}`, kind: 'assistant-text' });
      if (i % 10 === 0) {
        entries.push({ role: 'assistant', content: `任务 ${i}：做好了咖啡馆页面（深色主题，含菜单与地址）`, kind: 'task-summary' });
      }
    }
    const budget = historyBudget();
    const result = budgetHistory(entries, { budgetTokens: budget });

    // 截断确实发生，且显著变小
    expect(result.dropped).toBeGreaterThan(0);
    expect(result.tokensBefore).toBeGreaterThan(budget);
    expect(result.tokensAfter).toBeLessThanOrEqual(budget);
    // 摘要存在、第一条是 user、最近一轮在（最后一轮末尾还挂着 i=200 的 task-summary）
    expect(result.messages[0]!.role).toBe('user');
    expect(result.messages[0]!.content).toContain(HISTORY_SUMMARY_HEAD);
    expect(result.messages.at(-1)).toEqual({ role: 'assistant', content: entries.at(-1)!.content });
    expect(result.messages.at(-2)).toEqual({ role: 'assistant', content: entries.at(-2)!.content });
    expect(result.messages.at(-3)).toEqual({ role: 'user', content: entries.at(-3)!.content });
    // 任务结果进摘要：这里补一档更小的预算（默认预算下只截掉最前面十几条，还没截到任务结果）
    const tight = budgetHistory(entries, { budgetTokens: 20_000 });
    expect(tight.dropped).toBeGreaterThan(result.dropped);
    expect(tight.summary).toContain('任务结果：');
    expect(tight.summary).toContain('较早的任务结果（最近的在最后）');

    // 把 PR 要贴的数字打印出来（只在测试输出里，不参与断言）
    // eslint-disable-next-line no-console
    console.log(
      `[#74] 200 轮假会话：截断前 ${entries.length} 条消息 / 估算 ${result.tokensBefore} tok → ` +
        `截断后 ${result.messages.length} 条消息 / 估算 ${result.tokensAfter} tok ` +
        `（摘要 1 条，丢掉 ${result.dropped} 条；默认预算 ${budget}）`,
    );
    // eslint-disable-next-line no-console
    console.log(
      `[#74] 同会话收紧到 20000 tok 预算：截断后 ${tight.messages.length} 条消息 / 估算 ${tight.tokensAfter} tok ` +
        `（摘要 ${tight.summary!.length} 字，丢掉 ${tight.dropped} 条）`,
    );
  });

  it('短会话（10 轮）在默认预算下完全不动（不产生摘要）', () => {
    const entries = conversation(10, 30);
    const result = budgetHistory(entries, { budgetTokens: historyBudget() });
    expect(result.dropped).toBe(0);
    expect(result.summary).toBeNull();
    expect(result.messages).toHaveLength(entries.length);
  });
});

describe('kind 缺省时的推断', () => {
  it('user → user-text，assistant → assistant-text（老调用方不传 kind 也能用）', () => {
    const result = budgetHistory(
      [
        { role: 'user', content: '第一轮' },
        { role: 'assistant', content: '回复一' },
        { role: 'user', content: '第二轮' },
        { role: 'assistant', content: '回复二' },
      ],
      { budgetTokens: 4 },
    );
    expect(result.summary).toContain('用户：第一轮');
    expect(result.summary).not.toContain('回复一');
    expect(result.messages.at(-1)).toEqual({ role: 'assistant', content: '回复二' });
  });
});
