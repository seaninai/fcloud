import { describe, expect, it } from 'vitest';
import { estimateWaitMinutes, sameQueueTypes } from './queue-position.js';

describe('sameQueueTypes', () => {
  it('video 单独走 render 队列', () => {
    expect(sameQueueTypes('video')).toEqual(['video']);
  });
  it('其余类型共用 tasks 队列，且不含 video', () => {
    const types = sameQueueTypes('site');
    expect(types).toEqual(expect.arrayContaining(['site', 'slides', 'review', 'docx', 'xlsx']));
    expect(types).not.toContain('video');
    expect(sameQueueTypes('xlsx')).toEqual(types);
  });
});

describe('estimateWaitMinutes', () => {
  it('前面 N 个 × 平均时长，向上至少 1 分钟', () => {
    expect(estimateWaitMinutes(2, 150)).toBe(5);
    expect(estimateWaitMinutes(1, 10)).toBe(1);
  });
  it('前面没人或没有样本时不显示', () => {
    expect(estimateWaitMinutes(0, 150)).toBeNull();
    expect(estimateWaitMinutes(3, null)).toBeNull();
    expect(estimateWaitMinutes(3, 0)).toBeNull();
    expect(estimateWaitMinutes(3, Number.NaN)).toBeNull();
  });
});
