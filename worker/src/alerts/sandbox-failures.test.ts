import { describe, expect, it } from 'vitest';
import { SandboxCapacityError } from '@fcloud/shared';
import { SandboxFailureTracker } from './sandbox-failures.js';
import { SandboxReadyTimeoutError } from '../sandbox/errors.js';

const abortError = (): Error => {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
};

describe('建沙箱连续失败计数', () => {
  it('连续 3 次失败；成功一次清零', () => {
    const tracker = new SandboxFailureTracker();
    tracker.recordFailure(new Error('boom-1'), 1_000);
    tracker.recordFailure(new Error('boom-2'), 2_000);
    expect(tracker.snapshot().consecutive).toBe(2);

    tracker.recordFailure(new SandboxReadyTimeoutError('就绪超时'), 3_000);
    expect(tracker.snapshot().consecutive).toBe(3);

    tracker.recordSuccess();
    expect(tracker.snapshot()).toEqual({ consecutive: 0, lastError: null, lastAt: null });
  });

  it('容量不足（SandboxCapacityError）不计入，也不清零已有计数', () => {
    const tracker = new SandboxFailureTracker();
    tracker.recordFailure(new Error('boom'), 1_000);
    tracker.recordFailure(new SandboxCapacityError('配额满'), 2_000);
    expect(tracker.snapshot().consecutive).toBe(1);
  });

  it('Abort（断线 / 优雅退出）不计入', () => {
    const tracker = new SandboxFailureTracker();
    tracker.recordFailure(abortError(), 1_000);
    expect(tracker.snapshot().consecutive).toBe(0);
  });

  it('两次失败间隔超过 10 分钟时重新从 1 开始数', () => {
    const tracker = new SandboxFailureTracker();
    tracker.recordFailure(new Error('a'), 1_000);
    tracker.recordFailure(new Error('b'), 2_000);
    tracker.recordFailure(new Error('c'), 2_000 + 10 * 60_000 + 1);
    expect(tracker.snapshot().consecutive).toBe(1);
  });

  it('错误详情压成一行并截断', () => {
    const tracker = new SandboxFailureTracker();
    tracker.recordFailure(new Error(`第一行\n第二行\t${'x'.repeat(500)}`), 1_000);
    const snapshot = tracker.snapshot();
    expect(snapshot.lastError).not.toContain('\n');
    expect(snapshot.lastError?.length).toBeLessThanOrEqual(200);
  });
});
