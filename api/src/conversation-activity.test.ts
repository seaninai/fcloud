// 3.15.10 侧栏状态点：最新任务状态 + 对话回复 → activity。
import { describe, expect, it } from 'vitest';
import { conversationActivity } from './conversations.js';

describe('conversationActivity', () => {
  it('排队 / 执行 / 验收中都算在工作', () => {
    for (const s of ['queued', 'running', 'verifying']) {
      expect(conversationActivity(`${s}:01abc`, false)).toEqual({ state: 'running', taskId: '01abc' });
    }
  });
  it('done / failed 带任务 id；canceled 不显示', () => {
    expect(conversationActivity('done:01abc', false)).toEqual({ state: 'done', taskId: '01abc' });
    expect(conversationActivity('failed:01abc', false)).toEqual({ state: 'failed', taskId: '01abc' });
    expect(conversationActivity('canceled:01abc', false)).toBeNull();
  });
  it('没有任务：只有对话回复在生成时算在工作', () => {
    expect(conversationActivity(null, false)).toBeNull();
    expect(conversationActivity(null, true)).toEqual({ state: 'running', taskId: null });
    expect(conversationActivity('done:01abc', true)).toEqual({ state: 'running', taskId: null });
  });
});
