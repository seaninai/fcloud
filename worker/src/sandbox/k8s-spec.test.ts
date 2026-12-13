import { describe, expect, it } from 'vitest';
import { buildSandboxPod, exitCodeFromStatus, isQuotaRejection, sandboxPodName, validQuantity } from './k8s-spec.js';

describe('k8s 沙箱 Pod 规格', () => {
  const pod = buildSandboxPod({
    name: 'sbx-01jf',
    taskId: '01JF',
    profile: 'build',
    image: 'img:1',
    maxLifetimeSeconds: 3600,
  }) as any;

  it('满足 PSA restricted', () => {
    expect(pod.spec.securityContext.runAsNonRoot).toBe(true);
    expect(pod.spec.securityContext.seccompProfile.type).toBe('RuntimeDefault');
    const c = pod.spec.containers[0];
    expect(c.securityContext.allowPrivilegeEscalation).toBe(false);
    expect(c.securityContext.capabilities.drop).toEqual(['ALL']);
  });

  it('不给沙箱任何集群凭据和服务发现', () => {
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.enableServiceLinks).toBe(false);
  });

  it('设置存活兜底', () => {
    expect(pod.spec.activeDeadlineSeconds).toBe(3600);
  });

  it.each([
    ['build', '500m', '512Mi', '2Gi'],
    ['office', '500m', '512Mi', '4Gi'],
    ['render', '1500m', '1536Mi', '4Gi'],
  ] as const)('为 %s profile 设置资源', (profile, cpu, memory, ephemeral) => {
    const profiledPod = buildSandboxPod({ name: 'x', taskId: 'x', profile, image: 'i', maxLifetimeSeconds: 1 }) as any;
    expect(profiledPod.metadata.labels['fcloud.profile']).toBe(profile);
    expect(profiledPod.spec.containers[0].resources).toEqual({
      requests: { cpu: '25m', memory: '64Mi', 'ephemeral-storage': '256Mi' },
      limits: { cpu, memory, 'ephemeral-storage': ephemeral },
    });
    expect(profiledPod.spec.volumes).toEqual([
      { name: 'workspace', emptyDir: { sizeLimit: ephemeral } },
      { name: 'tmp', emptyDir: { sizeLimit: '512Mi' } },
    ]);
  });

  it('带上任务类型标签 fcloud.type（监控按它分组）；非法值或缺省时不贴', () => {
    const base = { name: 'x', taskId: 'x', profile: 'render', image: 'i', maxLifetimeSeconds: 1 } as const;
    expect((buildSandboxPod({ ...base, taskType: 'video' }) as any).metadata.labels['fcloud.type']).toBe('video');
    expect((buildSandboxPod(base) as any).metadata.labels['fcloud.type']).toBeUndefined();
    expect((buildSandboxPod({ ...base, taskType: 'Bad Type!' }) as any).metadata.labels['fcloud.type']).toBeUndefined();
  });

  it('按需带上镜像拉取凭据', () => {
    expect(pod.spec.imagePullSecrets).toBeUndefined();
    const priv = buildSandboxPod({ name: 'x', taskId: 'x', profile: 'build', image: 'i', maxLifetimeSeconds: 1, imagePullSecret: 'ghcr-pull' }) as any;
    expect(priv.spec.imagePullSecrets).toEqual([{ name: 'ghcr-pull' }]);
  });

  it('压测可覆盖 render 的 memory limit（默认仍是 1536Mi）', () => {
    const render = buildSandboxPod({ name: 'x', taskId: 'x', profile: 'render', image: 'i', maxLifetimeSeconds: 1 }) as any;
    expect(render.spec.containers[0].resources.limits.memory).toBe('1536Mi');
    const big = buildSandboxPod({
      name: 'x', taskId: 'x', profile: 'render', image: 'i', maxLifetimeSeconds: 1, memoryLimit: '2Gi',
    }) as any;
    expect(big.spec.containers[0].resources.limits.memory).toBe('2Gi');
    expect(big.spec.containers[0].resources.limits.cpu).toBe('1500m');
  });

  it('Pod 名符合 DNS-1123', () => {
    expect(sandboxPodName('01JF3K8M2Q7V9W0X4Y5Z6A7B8C')).toBe('sbx-01jf3k8m2q7v9w0x4y5z6a7b8c');
    expect(sandboxPodName('a_b/..')).toBe('sbx-ab');
    expect(sandboxPodName('___')).toBe('sbx-task');
  });

  it('识别配额拒绝', () => {
    expect(isQuotaRejection(403, 'pods "x" is forbidden: exceeded quota: sandbox-quota, requested: limits.cpu=500m')).toBe(true);
    expect(isQuotaRejection(403, 'pods is forbidden: User cannot create')).toBe(false);
    expect(isQuotaRejection(500, 'exceeded quota')).toBe(false);
  });

  it('exec 状态转退出码', () => {
    expect(exitCodeFromStatus({ status: 'Success' })).toBe(0);
    expect(
      exitCodeFromStatus({ status: 'Failure', reason: 'NonZeroExitCode', details: { causes: [{ reason: 'ExitCode', message: '124' }] } }),
    ).toBe(124);
    expect(exitCodeFromStatus({ status: 'Failure' })).toBe(1);
    expect(exitCodeFromStatus(null)).toBe(-1);
  });
});

describe('沙箱 request 可由配置覆盖（容量实验）', () => {
  const base = { name: 'sbx-x', taskId: 'x', profile: 'build' as const, image: 'img', maxLifetimeSeconds: 60 };
  const requests = (o: Parameters<typeof buildSandboxPod>[0]) =>
    (buildSandboxPod(o) as { spec: { containers: Array<{ resources: { requests: Record<string, string> } }> } }).spec.containers[0]!.resources.requests;

  it('不设 → 默认 25m / 64Mi', () => {
    expect(requests(base)).toMatchObject({ cpu: '25m', memory: '64Mi' });
  });
  it('设了合法值 → 用配置', () => {
    expect(requests({ ...base, cpuRequest: '40m', memoryRequest: '48Mi' })).toMatchObject({ cpu: '40m', memory: '48Mi' });
  });
  it('非法值 → 退回默认，不把坏值写进 Pod', () => {
    expect(requests({ ...base, cpuRequest: '25 m; rm', memoryRequest: 'lots' })).toMatchObject({ cpu: '25m', memory: '64Mi' });
  });
  it('validQuantity', () => {
    expect(validQuantity('25m', 'cpu')).toBe('25m');
    expect(validQuantity('0.5', 'cpu')).toBe('0.5');
    expect(validQuantity('64Mi', 'memory')).toBe('64Mi');
    expect(validQuantity('64Mi', 'cpu')).toBeUndefined();
    expect(validQuantity('', 'memory')).toBeUndefined();
  });
});
