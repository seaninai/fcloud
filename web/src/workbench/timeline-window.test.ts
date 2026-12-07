import { describe, expect, it } from 'vitest';
import { TIMELINE_PAGE_SIZE, planTimelineWindow } from './timeline-window.js';

describe('过程记录分页', () => {
  it('不超过一页时只有一页，显示全部', () => {
    const w = planTimelineWindow(3);
    expect(w).toMatchObject({ total: 3, page: 0, pages: 1, start: 0, end: 3, hasEarlier: false, hasLater: false });
  });

  it('null 页跟随最新一段', () => {
    const w = planTimelineWindow(85);
    expect(w).toMatchObject({ page: 2, start: 80, end: 85, hasEarlier: true, hasLater: false });
  });

  it('显式页固定，不随新事件增长而移动', () => {
    const before = planTimelineWindow(85, 1);
    const after = planTimelineWindow(120, 1);
    expect(before.start).toBe(TIMELINE_PAGE_SIZE);
    expect(after.start).toBe(TIMELINE_PAGE_SIZE);
    expect(before.page).toBe(1);
    expect(after.page).toBe(1);
  });

  it('页码越界会被夹到有效范围；总数为 0 也算一页', () => {
    expect(planTimelineWindow(50, 99).page).toBe(1);
    expect(planTimelineWindow(50, -5).page).toBe(0);
    expect(planTimelineWindow(0)).toMatchObject({ total: 0, pages: 1, page: 0, start: 0, end: 0 });
  });
});
