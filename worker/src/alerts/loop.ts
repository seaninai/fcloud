// 60 秒检查循环：上一轮没结束就跳过本轮（避免 K8s / DB 慢时任务叠加），stop() 后不再启动新发送。
import { ALERT_INTERVAL_MS } from './constants.js';
import type { AlertLogger } from './types.js';

export interface AlertLoopOptions {
  /** 只要求 runOnce；返回值不关心（单测里可以返回 void）。 */
  engine: { runOnce(): Promise<unknown> };
  logger: AlertLogger;
  intervalMs?: number;
}

export interface AlertLoop {
  stop(): void;
  /** 立即跑一轮（测试 / 手工触发用）；stop 后为空操作。 */
  runNow(): Promise<void>;
}

export function startAlertLoop(options: AlertLoopOptions): AlertLoop {
  let running = false;
  let stopped = false;

  const runNow = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      await options.engine.runOnce();
    } catch (error) {
      // engine 自己已经吞了业务异常；这里只兜底未预料的编程错误，且不打印可能带 URL 的原文。
      options.logger.warn(`告警检查异常：${(error as Error)?.name ?? 'Error'}`);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void runNow(), options.intervalMs ?? ALERT_INTERVAL_MS);
  timer.unref?.();

  return {
    runNow,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
