// 建沙箱连续失败计数（进程内）。
//
// 只统计 driver.create 真实抛出的异常：
//   - SandboxCapacityError 是正常的排队背压，不计入也不清零；
//   - Abort（断线 / 优雅退出）不是沙箱故障，不计入；
//   - 成功建出沙箱清零；
//   - 失败之间超过 10 分钟视为新的一段（避免把几小时前的失败累加到 3）。
// 进程内计数在滚动更新 / 多副本时各自独立；去重由 Redis 兜住重复，PR 里有说明。
import { SandboxCapacityError } from '@fcloud/shared';
import { SANDBOX_FAILURE_WINDOW_MS } from './constants.js';
import type { SandboxFailureSnapshot } from './rules.js';
import { oneLine } from './text.js';

const isAbort = (error: Error): boolean =>
  error.name === 'AbortError' || (error as Error & { code?: string }).code === 'ABORT_ERR';

export class SandboxFailureTracker {
  private consecutive = 0;
  private lastAtMs: number | null = null;
  private lastErrorMessage: string | null = null;

  recordSuccess(): void {
    this.consecutive = 0;
    this.lastAtMs = null;
    this.lastErrorMessage = null;
  }

  recordFailure(error: Error, now: number = Date.now()): void {
    if (error instanceof SandboxCapacityError || isAbort(error)) return;
    // 上一段失败已经过去太久：重新从 1 开始数。
    if (this.lastAtMs !== null && now - this.lastAtMs > SANDBOX_FAILURE_WINDOW_MS) this.consecutive = 0;
    this.consecutive += 1;
    this.lastAtMs = now;
    this.lastErrorMessage = oneLine(error.message || error.name || '未知错误').slice(0, 200);
  }

  snapshot(): SandboxFailureSnapshot {
    return {
      consecutive: this.consecutive,
      lastError: this.lastErrorMessage,
      lastAt: this.lastAtMs === null ? null : new Date(this.lastAtMs).toISOString(),
    };
  }

  /** 单测用。 */
  reset(): void {
    this.recordSuccess();
  }
}
