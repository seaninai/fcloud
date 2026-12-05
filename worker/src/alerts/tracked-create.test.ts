import { describe, expect, it, vi } from 'vitest';
import type { SandboxDriver } from '@fcloud/shared';
import { SandboxReadyTimeoutError } from '../sandbox/errors.js';
import { SandboxFailureTracker } from './sandbox-failures.js';
import { createSandboxTracked } from './tracked-create.js';

const fakeSandbox = { exec: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 0 }) };
const options = { taskId: 'task-1', profile: 'build' as const, onProgress: () => {} };

describe('createSandboxTracked（lifecycle 的建沙箱埋点）', () => {
  it('成功时清零并原样返回沙箱', async () => {
    const tracker = new SandboxFailureTracker();
    tracker.recordFailure(new Error('old'), Date.now());
    const driver = { create: vi.fn(async () => fakeSandbox) } as unknown as Pick<SandboxDriver, 'create'>;
    const result = await createSandboxTracked(driver, tracker, options);
    expect(result).toBe(fakeSandbox);
    expect(tracker.snapshot().consecutive).toBe(0);
    expect(driver.create).toHaveBeenCalledWith(options);
  });

  it('失败时计数并原样抛出（不吞错）', async () => {
    const tracker = new SandboxFailureTracker();
    const error = new SandboxReadyTimeoutError('就绪超时');
    const driver = { create: vi.fn(async () => Promise.reject(error)) } as unknown as Pick<SandboxDriver, 'create'>;
    await expect(createSandboxTracked(driver, tracker, options)).rejects.toBe(error);
    expect(tracker.snapshot().consecutive).toBe(1);
  });

  it('没有 tracker 时行为不变', async () => {
    const driver = { create: vi.fn(async () => fakeSandbox) } as unknown as Pick<SandboxDriver, 'create'>;
    await expect(createSandboxTracked(driver, undefined, options)).resolves.toBe(fakeSandbox);
  });
});
