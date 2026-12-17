// 3.15.10 侧栏状态点的判定。
import { describe, expect, it } from 'vitest';
import type { Conversation } from '@fcloud/shared';
import { anyRunning, markAllFinishedSeen, mergeActivity, sessionDot } from './session-dots.js';

const conv = (id: string, activity: Conversation['activity']): Conversation =>
  ({ id, title: id, createdAt: '', updatedAt: '', activity });
const base = { runningId: null, selectedId: null, seen: {} };

describe('sessionDot', () => {
  it('后台会话在跑：不用切过去也亮金点', () => {
    expect(sessionDot(conv('a', { state: 'running', taskId: 't1' }), { ...base, selectedId: 'b' })).toBe('running');
  });
  it('当前会话本地知道在跑（列表还没刷新）也亮金点', () => {
    expect(sessionDot(conv('a', null), { ...base, runningId: 'a' })).toBe('running');
  });
  it('做完 / 出问题：没看过亮绿 / 红；看过就不亮', () => {
    expect(sessionDot(conv('a', { state: 'done', taskId: 't1' }), base)).toBe('done');
    expect(sessionDot(conv('a', { state: 'failed', taskId: 't1' }), base)).toBe('failed');
    expect(sessionDot(conv('a', { state: 'done', taskId: 't1' }), { ...base, seen: { a: 't1' } })).toBeNull();
    // 看过的是上一个任务，新任务又结束了 → 再亮
    expect(sessionDot(conv('a', { state: 'done', taskId: 't2' }), { ...base, seen: { a: 't1' } })).toBe('done');
  });
  it('正在看的会话不显示结局点；没有任务不显示', () => {
    expect(sessionDot(conv('a', { state: 'failed', taskId: 't1' }), { ...base, selectedId: 'a' })).toBeNull();
    expect(sessionDot(conv('a', null), base)).toBeNull();
  });
});

describe('辅助函数', () => {
  it('第一次使用：历史结局全部记为看过', () => {
    const seen = markAllFinishedSeen([conv('a', { state: 'done', taskId: 't1' }), conv('b', { state: 'running', taskId: 't2' }), conv('c', null)], {});
    expect(seen).toEqual({ a: 't1' });
  });
  it('anyRunning：本地或列表里有在跑的就轮询', () => {
    expect(anyRunning([conv('a', { state: 'done', taskId: 't' })], null)).toBe(false);
    expect(anyRunning([conv('a', { state: 'running', taskId: 't' })], null)).toBe(true);
    expect(anyRunning([], 'x')).toBe(true);
  });
  it('mergeActivity 只更新状态，不动标题，不加新会话；没变化返回原数组', () => {
    const current = [conv('a', null), { ...conv('b', null), title: '本地新标题' }];
    const fresh = [conv('a', { state: 'running', taskId: 't' }), conv('b', null), conv('z', null)];
    const merged = mergeActivity(current, fresh);
    expect(merged.map((c) => c.id)).toEqual(['a', 'b']);
    expect(merged[0]!.activity).toEqual({ state: 'running', taskId: 't' });
    expect(merged[1]!.title).toBe('本地新标题');
    expect(mergeActivity(merged, fresh)).toBe(merged);
  });
});
