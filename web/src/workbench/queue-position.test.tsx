import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api.js';
import { QUEUE_POLL_MS, queueLabel, useQueuePosition } from './queue-position.js';

describe('queueLabel', () => {
  it('显示前面还有几个和预计时间', () => {
    expect(queueLabel({ position: 3, etaMinutes: 8 })).toBe('排队中 · 前面还有 3 个任务 · 预计约 8 分钟');
    expect(queueLabel({ position: 2, etaMinutes: null })).toBe('排队中 · 前面还有 2 个任务');
    expect(queueLabel({ position: 0, etaMinutes: null })).toBe('排队中 · 下一个就轮到你');
  });
  it('拿不到位置时退回原文案', () => {
    expect(queueLabel(null)).toBe('排队中…');
    expect(queueLabel({ position: null, etaMinutes: null })).toBe('排队中…');
  });
});

describe('useQueuePosition', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  function Probe(props: { queued: boolean }) {
    return <span>{queueLabel(useQueuePosition('t1', props.queued))}</span>;
  }

  it('排队时每 10 秒刷新，开始运行后停止', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    const spy = vi.spyOn(api, 'queuePosition')
      .mockResolvedValueOnce({ position: 2, etaMinutes: 5 })
      .mockResolvedValueOnce({ position: 1, etaMinutes: 3 });
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => { root.render(<Probe queued />); });
    expect(host.textContent).toBe('排队中 · 前面还有 2 个任务 · 预计约 5 分钟');
    await act(async () => { await vi.advanceTimersByTimeAsync(QUEUE_POLL_MS); });
    expect(host.textContent).toBe('排队中 · 前面还有 1 个任务 · 预计约 3 分钟');
    await act(async () => { root.render(<Probe queued={false} />); });
    expect(host.textContent).toBe('排队中…');
    await act(async () => { await vi.advanceTimersByTimeAsync(QUEUE_POLL_MS * 3); });
    expect(spy).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
  });
});
