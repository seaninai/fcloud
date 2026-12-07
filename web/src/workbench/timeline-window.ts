// 过程记录分页（移植自 FinalCheck desktop/src/renderer/lib/timeline-window.mjs，Apache-2.0）。
//
// page = null 表示跟随最新一段；用户点了「更早 / 更后」后固定在他选的那一页，
// 新事件继续增长也不会把他正在看的记录挤走。分页只切视图，不丢源数据。
export const TIMELINE_PAGE_SIZE = 40;

export interface TimelineWindow {
  total: number;
  page: number;
  pages: number;
  lastPage: number;
  start: number;
  end: number;
  hasEarlier: boolean;
  hasLater: boolean;
}

export function planTimelineWindow(total: number, page: number | null = null, pageSize = TIMELINE_PAGE_SIZE): TimelineWindow {
  const count = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  const size = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : TIMELINE_PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(count / size));
  const lastPage = pages - 1;
  const selected = page == null || !Number.isFinite(page) ? lastPage : Math.max(0, Math.min(lastPage, Math.floor(page)));
  const start = selected * size;
  const end = Math.min(count, start + size);
  return { total: count, page: selected, pages, lastPage, start, end, hasEarlier: selected > 0, hasLater: selected < lastPage };
}
