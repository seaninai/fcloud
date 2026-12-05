// k8s 沙箱驱动集成测试（要真集群；CI 不跑）。
// 需要：SANDBOX_K8S_INT_TEST=1、SANDBOX_K8S_SERVER、SANDBOX_K8S_TOKEN_FILE（worker SA 的 token）、
//      NODE_EXTRA_CA_CERTS（集群 CA）、SANDBOX_IMAGE。
import { describe, expect, it } from 'vitest';
import { SandboxCapacityError } from '@fcloud/shared';
import { createK8sSandboxDriverFromEnv } from './k8s.js';

const runnable = process.env.SANDBOX_K8S_INT_TEST === '1';

describe.runIf(runnable)('K8sSandboxDriver（真集群）', () => {
  const driver = runnable ? createK8sSandboxDriverFromEnv() : (null as never);
  const id = (s: string) => `int-${s}-${Date.now().toString(36)}`;

  it('创建 → 非 root → 写读文件（含二进制）→ 归档往返 → 删除后无残留', async () => {
    const sb = await driver.create({ taskId: id('basic'), profile: 'build' });
    try {
      const who = await sb.exec('id -u && pwd');
      expect(who.exitCode).toBe(0);
      expect(who.stdout).toContain('10001');
      expect(who.stdout).toContain('/workspace');

      await sb.writeFile('/workspace/dist/index.html', '<h1>你好</h1>');
      expect(new TextDecoder().decode(await sb.readFile('/workspace/dist/index.html'))).toBe('<h1>你好</h1>');

      const bin = new Uint8Array(300_000).map((_, i) => (i * 7) % 256); // 跨多个 stdin 分片
      await sb.writeFile('/workspace/bin.dat', bin);
      expect(Buffer.from(await sb.readFile('/workspace/bin.dat')).equals(Buffer.from(bin))).toBe(true);

      await sb.writeFile('/workspace/empty.txt', '');
      expect((await sb.readFile('/workspace/empty.txt')).length).toBe(0);

      const tgz = await sb.getArchive('/workspace/dist');
      await sb.putArchive('/workspace/copy', tgz);
      expect((await sb.exec('cat copy/index.html')).stdout).toBe('<h1>你好</h1>');

      const env = await sb.exec('echo "$FOO"', { env: { FOO: "a'b c" } });
      expect(env.stdout.trim()).toBe("a'b c");

      const fail = await sb.exec('echo oops >&2; exit 3');
      expect(fail.exitCode).toBe(3);
      expect(fail.stderr).toContain('oops');
    } finally {
      await sb.destroy();
    }
    await sb.destroy(); // 幂等
  }, 180_000);

  it('超时返回 -1', async () => {
    const sb = await driver.create({ taskId: id('timeout'), profile: 'build' });
    try {
      const r = await sb.exec('sleep 30', { timeoutMs: 2_000 });
      expect(r.exitCode).toBe(-1);
    } finally {
      await sb.destroy();
    }
  }, 180_000);

  it('沙箱访问不到集群内部、能访问公网、拿不到 SA token', async () => {
    const sb = await driver.create({ taskId: id('net'), profile: 'build' });
    try {
      const probe = (url: string) =>
        sb.exec(`node -e "fetch('${url}',{signal:AbortSignal.timeout(4000)}).then(r=>console.log('OPEN',r.status)).catch(e=>console.log('BLOCKED'))"`);
      expect((await probe('http://mysql.fcloud:3306')).stdout).toContain('BLOCKED');
      expect((await probe('http://s3.fcloud:9000/health')).stdout).toContain('BLOCKED');
      expect((await probe('https://kubernetes.default')).stdout).toContain('BLOCKED');
      expect((await probe('https://registry.npmjs.org/')).stdout).toContain('OPEN');
      const sa = await sb.exec('ls /var/run/secrets/kubernetes.io 2>&1; echo END');
      expect(sa.stdout).not.toContain('serviceaccount');
    } finally {
      await sb.destroy();
    }
  }, 180_000);

  it('配额满时抛 SandboxCapacityError', async () => {
    // 配额 limits.cpu=1500m：一个 render(1500m) 占满后，再建一个 build 应被拒
    // 先等前面测试删掉的 Pod 真正消失（Terminating 期间仍占配额）
    for (let i = 0; i < 60 && (await driver.list()).length > 0; i++) await new Promise((r) => setTimeout(r, 1000));
    const big = await driver.create({ taskId: id('big'), profile: 'render' });
    try {
      await expect(driver.create({ taskId: id('over'), profile: 'build' })).rejects.toBeInstanceOf(SandboxCapacityError);
    } finally {
      await big.destroy();
    }
  }, 180_000);
});
