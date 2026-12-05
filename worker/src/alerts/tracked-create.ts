// 建沙箱的实际调用包装：lifecycle 用它包住 driver.create，成功清零、失败计数。
// 单独成文件是为了能直接单测「哪些错误计入 / 不计入」。
import type { SandboxDriver } from '@fcloud/shared';
import type { SandboxFailureTracker } from './sandbox-failures.js';

export type SandboxFailureSink = Pick<SandboxFailureTracker, 'recordSuccess' | 'recordFailure'>;
type CreateOptions = Parameters<SandboxDriver['create']>[0];
type CreatedSandbox = Awaited<ReturnType<SandboxDriver['create']>>;

export async function createSandboxTracked(
  driver: Pick<SandboxDriver, 'create'>,
  failures: SandboxFailureSink | undefined,
  options: CreateOptions,
): Promise<CreatedSandbox> {
  try {
    const sandbox = await driver.create(options);
    failures?.recordSuccess();
    return sandbox;
  } catch (error) {
    failures?.recordFailure(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
}
