// 沙箱驱动的集成测试（要 Docker；CI 默认不跑，用 *.int.test.ts 约定）。
// vitest 的 include 是 **/*.{test,spec}.?(c|m)[jt]s?(x)，所以默认不会匹配 .int.test.ts；
// 本地手动跑：npx vitest run src/sandbox/docker.int.test.ts --include '**/*.int.test.ts'
import { describe, expect, it } from 'vitest';
import { DockerSandboxDriver } from './docker.js';

const IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'node:22-bookworm';
const runnable = process.env.SANDBOX_INT_TEST === '1';

describe.runIf(runnable)('DockerSandboxDriver（真 Docker）', () => {
  it('创建 → exec → 写读文件 → destroy，destroy 后容器不残留', async () => {
    const driver = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-int' });
    const sandbox = await driver.create({ taskId: 'int-1', profile: 'build' });
    try {
      const whoami = await sandbox.exec('whoami');
      expect(whoami.exitCode).toBe(0);
      expect(whoami.stdout.trim()).not.toBe('root'); // 非 root 运行

      await sandbox.writeFile('/workspace/dist/index.html', '<h1>hi</h1>');
      const read = await sandbox.readFile('/workspace/dist/index.html');
      expect(new TextDecoder().decode(read)).toBe('<h1>hi</h1>');
    } finally {
      await sandbox.destroy();
    }
    const count = await driver.countContainers();
    expect(count).toBe(0);
  }, 120_000);

  it('exec 超时返回 exitCode=-1', async () => {
    const driver = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-int' });
    const sandbox = await driver.create({ taskId: 'int-2', profile: 'build' });
    try {
      const res = await sandbox.exec('sleep 30', { timeoutMs: 2_000 });
      expect(res.exitCode).toBe(-1);
      expect(res.stderr).toContain('超时');
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);

  it('容量上限抛 SandboxCapacityError', async () => {
    const driver = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-int', maxContainers: 1 });
    const first = await driver.create({ taskId: 'int-3a', profile: 'build' });
    try {
      await expect(driver.create({ taskId: 'int-3b', profile: 'build' })).rejects.toThrow(/容量已满/);
    } finally {
      await first.destroy();
    }
  }, 120_000);
});
