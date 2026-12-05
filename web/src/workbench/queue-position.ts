import { useEffect, useState } from 'react';
import { api, type QueuePosition } from '../api.js';

export const QUEUE_POLL_MS = 10_000;

/** 排队状态行文案（#84）。拿不到位置时退回原来的「排队中…」。 */
export function queueLabel(info: QueuePosition | null): string {
  if (!info || info.position === null) return '排队中…';
  if (info.position === 0) return '排队中 · 下一个就轮到你';
  const eta = info.etaMinutes ? ` · 预计约 ${info.etaMinutes} 分钟` : '';
  return `排队中 · 前面还有 ${info.position} 个任务${eta}`;
}

/** 任务排队时每 10 秒取一次位置；开始运行后停止并清空。失败静默，保持旧值。 */
export function useQueuePosition(taskId: string, queued: boolean): QueuePosition | null {
  const [info, setInfo] = useState<QueuePosition | null>(null);
  useEffect(() => {
    if (!queued) { setInfo(null); return; }
    let controller: AbortController | undefined;
    let stopped = false;
    const load = () => {
      controller?.abort();
      controller = new AbortController();
      api.queuePosition(taskId, controller.signal).then((next) => { if (!stopped) setInfo(next); }, () => {});
    };
    load();
    const timer = setInterval(load, QUEUE_POLL_MS);
    return () => { stopped = true; clearInterval(timer); controller?.abort(); };
  }, [taskId, queued]);
  return info;
}
