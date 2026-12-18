// 漏洞 4（2026-12）：worker 崩溃后，遗留沙箱按「主人还活着吗」回收。
//
// 以前只按存活时长（maxAgeMs）回收：worker 一崩，沙箱里的渲染还会继续跑，
// 要等到 staleMs（默认 30 分钟）才被删，这段时间内存一直被占着。
//
// 修复：
//   1. 每个 worker 启动生成 workerId，每 20 秒写一个 TTL 60 秒的心跳键；
//   2. 创建沙箱时给 Pod 打 label `fcloud.dev/worker=<workerId>`；
//   3. reap loop 额外检查：owner 的心跳键已经不存在超过 2 分钟 → 删这个 Pod（带 uid precondition）；
//   4. 没有 worker label 的老 Pod、或心跳键还在的 Pod → 只走原来的存活时长逻辑。
import { describe, expect, it, vi } from 'vitest';
import { K8sSandboxDriver, type SandboxPodLike } from './k8s.js';

/** 假 k8s API：只实现 reapStale 需要的 list / delete。 */
function fakeApi(opts: { pods: SandboxPodLike[]; deleteStatus?: number }) {
  const deletes: Array<{ name: string; uid?: string }> = [];
  const ns = 'ns';
  return {
    deletes,
    podPath(namespace: string, name?: string, query?: string) {
      void namespace;
      void query;
      return name ? `/pod/${name}` : '/pod';
    },
    async request(method: string, path: string, body?: unknown) {
      void ns;
      if (method === 'GET') return { items: opts.pods.map(toK8sPod) };
      if (method === 'DELETE') {
        const name = path.split('/').pop() ?? '';
        const pre = (body as { preconditions?: { uid?: string } } | undefined)?.preconditions;
        deletes.push({ name, ...(pre?.uid ? { uid: pre.uid } : {}) });
        const status = opts.deleteStatus ?? 200;
        if (status !== 200) throw Object.assign(new Error('boom'), { status });
        return {};
      }
      return {};
    },
  };
}

/** 把测试用的 Pod 描述转成 k8s 列表接口的形状。 */
function toK8sPod(p: SandboxPodLike) {
  return {
    metadata: { name: p.name, creationTimestamp: p.createdAt, labels: p.labels ?? {}, uid: p.uid },
    status: { phase: p.phase ?? 'Running' },
  };
}

function driver(api: ReturnType<typeof fakeApi>, maxLifetimeSeconds = 3600) {
  return new K8sSandboxDriver({
    api: api as never,
    namespace: 'ns',
    image: 'img',
    pollIntervalMs: 10,
    maxLifetimeSeconds,
  });
}

describe('reapStale：按 owner 心跳回收（漏洞 4）', () => {
  const now = Date.parse('2026-12-18T00:00:00Z');

  it('owner 心跳还在 → 不删（即使 Pod 已经跑了很久）', async () => {
    const pods: SandboxPodLike[] = [
      { name: 'sbx-a', createdAt: new Date(now - 60_000).toISOString(), uid: 'uid-a', labels: { 'fcloud.dev/worker': 'w1' } },
    ];
    const api = fakeApi({ pods });
    const drv = driver(api);
    // owner() 说 w1 还活着
    drv.ownerAlive = async (workerId: string) => workerId === 'w1';
    const removed = await drv.reapStale(24 * 3600_000, { now });
    expect(removed).toEqual([]);
    expect(api.deletes).toEqual([]);
  });

  it('owner 心跳消失超过 2 分钟 → 删掉这个 Pod（带 uid precondition）', async () => {
    const pods: SandboxPodLike[] = [
      { name: 'sbx-b', createdAt: new Date(now - 60_000).toISOString(), uid: 'uid-b', labels: { 'fcloud.dev/worker': 'w1' } },
    ];
    const api = fakeApi({ pods });
    const drv = driver(api);
    // owner 已消失超过 2 分钟（goneMs 给出来）
    drv.ownerAlive = async () => false;
    drv.ownerGoneMs = async () => 3 * 60_000;
    const removed = await drv.reapStale(24 * 3600_000, { now });
    expect(removed).toEqual(['sbx-b']);
    // 删除必须带 uid precondition：不能删到重投后新建的同名 Pod
    expect(api.deletes).toEqual([{ name: 'sbx-b', uid: 'uid-b' }]);
  });

  it('owner 心跳刚消失（不到 2 分钟）→ 先不删（可能是 worker 正在重启）', async () => {
    const pods: SandboxPodLike[] = [
      { name: 'sbx-c', createdAt: new Date(now - 60_000).toISOString(), uid: 'uid-c', labels: { 'fcloud.dev/worker': 'w1' } },
    ];
    const api = fakeApi({ pods });
    const drv = driver(api);
    drv.ownerAlive = async () => false;
    drv.ownerGoneMs = async () => 30_000;
    const removed = await drv.reapStale(24 * 3600_000, { now });
    expect(removed).toEqual([]);
    expect(api.deletes).toEqual([]);
  });

  it('没有 worker label 的老 Pod → 只走原来的存活时长逻辑', async () => {
    const pods: SandboxPodLike[] = [
      { name: 'sbx-old-young', createdAt: new Date(now - 60_000).toISOString(), uid: 'u1' },
      { name: 'sbx-old-stale', createdAt: new Date(now - 48 * 3600_000).toISOString(), uid: 'u2' },
    ];
    const api = fakeApi({ pods });
    const drv = driver(api);
    // ownerAlive 永远 false（没有 label 的 Pod 不该被这条规则命中）
    drv.ownerAlive = async () => false;
    drv.ownerGoneMs = async () => 60 * 60_000;
    const removed = await drv.reapStale(24 * 3600_000, { now });
    // 只删超龄的那一个
    expect(removed).toEqual(['sbx-old-stale']);
    expect(api.deletes).toEqual([{ name: 'sbx-old-stale', uid: 'u2' }]);
  });

  it('已结束的 Pod（Failed / Succeeded）照旧无条件清掉', async () => {
    const pods: SandboxPodLike[] = [
      { name: 'sbx-failed', createdAt: new Date(now - 1_000).toISOString(), uid: 'uf', phase: 'Failed', labels: { 'fcloud.dev/worker': 'w1' } },
      { name: 'sbx-ok', createdAt: new Date(now - 1_000).toISOString(), uid: 'uo', phase: 'Succeeded' },
    ];
    const api = fakeApi({ pods });
    const drv = driver(api);
    drv.ownerAlive = async () => true; // 即使 owner 活着，结束的 Pod 也该清
    const removed = await drv.reapStale(24 * 3600_000, { now });
    expect(removed).toEqual(['sbx-failed', 'sbx-ok']);
  });

  it('没配 ownerAlive（老调用方）时行为与以前完全一致', async () => {
    const pods: SandboxPodLike[] = [
      { name: 'sbx-x', createdAt: new Date(now - 60_000).toISOString(), uid: 'ux', labels: { 'fcloud.dev/worker': 'w1' } },
    ];
    const api = fakeApi({ pods });
    const drv = driver(api);
    // 不设置 ownerAlive：只按存活时长
    const removed = await drv.reapStale(24 * 3600_000, { now });
    expect(removed).toEqual([]);
  });

  it('owner 检查抛错不影响清理（按「还活着」处理，不误删）', async () => {
    const pods: SandboxPodLike[] = [
      { name: 'sbx-e', createdAt: new Date(now - 60_000).toISOString(), uid: 'ue', labels: { 'fcloud.dev/worker': 'w1' } },
    ];
    const api = fakeApi({ pods });
    const drv = driver(api);
    drv.ownerAlive = async () => {
      throw new Error('redis 挂了');
    };
    const removed = await drv.reapStale(24 * 3600_000, { now });
    expect(removed).toEqual([]);
    expect(api.deletes).toEqual([]);
  });
});

describe('worker 心跳键（漏洞 4）', () => {
  it('workerHeartbeatKey 是稳定的键名，带 TTL 参数', async () => {
    const { workerHeartbeatKey, WORKER_HEARTBEAT_TTL_SECONDS } = await import('./k8s.js');
    expect(workerHeartbeatKey('w-abc')).toBe('worker:heartbeat:w-abc');
    // TTL 60 秒 = 3 个心跳周期（20 秒一次），容忍两次丢包
    expect(WORKER_HEARTBEAT_TTL_SECONDS).toBe(60);
  });
});
