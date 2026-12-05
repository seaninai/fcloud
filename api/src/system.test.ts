// 系统页数据源的单元测试（issue #37）。
// 不依赖真集群 / 真 RabbitMQ / 真 MySQL：k8s 与 AMQP 都不可用时，
// 各字段必须降级为 null 而不是让接口 500 —— 这是 issue 的硬要求。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import {
  QUEUE_NAMES,
  SYSTEM_CACHE_MS,
  collectSystem,
  fetchNode,
  fetchPods,
  fetchQueues,
  fetchSandbox,
  fetchStorage,
  nodeIsReady,
  parseBytes,
  parseCpuToMillicores,
  podIsReady,
  podRestarts,
  readK8sConnection,
  resetSystemCache,
  sumPodUsage,
} from './system.js';

afterEach(() => {
  resetSystemCache();
  vi.unstubAllGlobals();
});

describe('parseCpuToMillicores：k8s CPU 单位', () => {
  it('毫核 / 核 / 微核 / 纳核', () => {
    expect(parseCpuToMillicores('1000m')).toBe(1000);
    expect(parseCpuToMillicores('1500m')).toBe(1500);
    expect(parseCpuToMillicores('1')).toBe(1000);
    expect(parseCpuToMillicores('0.5')).toBe(500);
    expect(parseCpuToMillicores('500u')).toBe(1); // 0.5 毫核四舍五入
    expect(parseCpuToMillicores('1000000n')).toBe(1);
  });

  it('数字输入按核处理', () => {
    expect(parseCpuToMillicores(2)).toBe(2000);
    expect(parseCpuToMillicores(0.25)).toBe(250);
  });

  it('非法值 → null，不抛错', () => {
    expect(parseCpuToMillicores(undefined)).toBeNull();
    expect(parseCpuToMillicores('')).toBeNull();
    expect(parseCpuToMillicores('abc')).toBeNull();
    expect(parseCpuToMillicores(Number.NaN)).toBeNull();
  });
});

describe('parseBytes：k8s 内存单位', () => {
  it('二进制单位（1024 进制）', () => {
    expect(parseBytes('1Ki')).toBe(1024);
    expect(parseBytes('512Mi')).toBe(512 * 1024 ** 2);
    expect(parseBytes('2Gi')).toBe(2 * 1024 ** 3);
    expect(parseBytes('1Ti')).toBe(1024 ** 4);
  });

  it('十进制单位（1000 进制）', () => {
    expect(parseBytes('1K')).toBe(1000);
    expect(parseBytes('1M')).toBe(1_000_000);
    expect(parseBytes('2G')).toBe(2_000_000_000);
  });

  it('纯字节', () => {
    expect(parseBytes('12345')).toBe(12345);
    expect(parseBytes(12345)).toBe(12345);
  });

  it('非法值 → null', () => {
    expect(parseBytes('')).toBeNull();
    expect(parseBytes('12XB')).toBeNull();
    expect(parseBytes(undefined)).toBeNull();
  });
});

describe('sumPodUsage：多容器聚合', () => {
  it('把每个容器的 usage 相加', () => {
    const result = sumPodUsage({
      containers: [
        { name: 'a', usage: { cpu: '100m', memory: '64Mi' } },
        { name: 'b', usage: { cpu: '50m', memory: '32Mi' } },
      ],
    });
    expect(result.cpuMillicores).toBe(150);
    expect(result.memoryBytes).toBe(96 * 1024 ** 2);
  });

  it('没有 containers 数组时退回顶层 usage', () => {
    expect(sumPodUsage({ usage: { cpu: '200m', memory: '128Mi' } })).toEqual({
      cpuMillicores: 200,
      memoryBytes: 128 * 1024 ** 2,
    });
  });

  it('全空 → 两个 null（不假装是 0）', () => {
    expect(sumPodUsage({})).toEqual({ cpuMillicores: null, memoryBytes: null });
  });
});

describe('nodeIsReady / podIsReady / podRestarts', () => {
  it('节点 Ready 条件', () => {
    expect(nodeIsReady({ status: { conditions: [{ type: 'Ready', status: 'True' }] } })).toBe(true);
    expect(nodeIsReady({ status: { conditions: [{ type: 'Ready', status: 'False' }] } })).toBe(false);
    expect(nodeIsReady({})).toBe(false);
  });

  it('Pod 全部容器就绪才算就绪', () => {
    expect(podIsReady({ status: { containerStatuses: [{ ready: true }, { ready: true }] } })).toBe(true);
    expect(podIsReady({ status: { containerStatuses: [{ ready: true }, { ready: false }] } })).toBe(false);
    // 没有 containerStatuses（Pending）：不当作就绪
    expect(podIsReady({ status: { phase: 'Pending' } })).toBe(false);
  });

  it('重启次数是各容器之和', () => {
    expect(podRestarts({ status: { containerStatuses: [{ restartCount: 2 }, { restartCount: 3 }] } })).toBe(5);
    expect(podRestarts({})).toBe(0);
  });
});

describe('readK8sConnection：本地无集群', () => {
  it('没有 KUBERNETES_SERVICE_HOST → null（本地开发）', () => {
    expect(readK8sConnection({})).toBeNull();
  });

  it('有 host 但没有 SA token 文件 → null（不抛错）', () => {
    expect(readK8sConnection({ KUBERNETES_SERVICE_HOST: '10.43.0.1', KUBERNETES_SERVICE_PORT: '443' })).toBeNull();
  });
});

describe('k8s 不可用时各采集函数降级为 null', () => {
  it('conn 为 null 时直接返回 null，不发请求', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect(await fetchNode(null)).toBeNull();
    expect(await fetchPods(null, 'fcloud')).toBeNull();
    expect(await fetchSandbox(null, 'fcloud-sandbox')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('k8s 请求失败时降级为 null', () => {
  const conn = { server: 'https://k8s.test', token: 'test-token' };

  it('fetchNode：403 / 网络错误 → null', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403 }));
    expect(await fetchNode(conn)).toBeNull();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    expect(await fetchNode(conn)).toBeNull();
  });

  it('fetchPods：请求失败 → null（不是空数组）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    expect(await fetchPods(conn, 'fcloud')).toBeNull();
  });

  it('fetchSandbox：请求失败 → null', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403 }));
    expect(await fetchSandbox(conn, 'fcloud-sandbox')).toBeNull();
  });
});

describe('k8s 正常时解析响应', () => {
  const conn = { server: 'https://k8s.test', token: 'test-token' };

  it('fetchNode 组装节点信息（含 metrics 缺失）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/api/v1/nodes')) {
          return {
            ok: true,
            json: async () => ({
              items: [
                {
                  metadata: { name: 'node-1' },
                  status: {
                    capacity: { cpu: '4', memory: '8Gi' },
                    conditions: [{ type: 'Ready', status: 'True' }],
                  },
                },
              ],
            }),
          };
        }
        if (String(url).includes('/api/v1/pods')) {
          return { ok: true, json: async () => ({ items: [{ status: { phase: 'Running' } }, { status: { phase: 'Running' } }] }) };
        }
        // metrics 不可用
        return { ok: false, status: 404 };
      }),
    );
    const node = await fetchNode(conn);
    expect(node).toMatchObject({
      name: 'node-1',
      cpuCores: 4,
      cpuMillicores: null, // metrics-server 没装
      memoryTotalBytes: 8 * 1024 ** 3,
      memoryUsedBytes: null,
      podCount: 2,
    });
  });

  it('fetchNode 带 metrics 时给用量', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/api/v1/nodes')) {
          return {
            ok: true,
            json: async () => ({
              items: [{ metadata: { name: 'n1' }, status: { capacity: { cpu: '4', memory: '8Gi' }, conditions: [{ type: 'Ready', status: 'True' }] } }],
            }),
          };
        }
        if (String(url).includes('/apis/metrics.k8s.io/v1beta1/nodes')) {
          return { ok: true, json: async () => ({ items: [{ metadata: { name: 'n1' }, usage: { cpu: '1250m', memory: '3Gi' } }] }) };
        }
        return { ok: true, json: async () => ({ items: [] }) };
      }),
    );
    const node = await fetchNode(conn);
    expect(node?.cpuMillicores).toBe(1250);
    expect(node?.memoryUsedBytes).toBe(3 * 1024 ** 3);
  });

  it('fetchPods 合并 metrics，只从重启过的容器提取重启时间', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/apis/metrics')) {
          return { ok: true, json: async () => ({ items: [{ metadata: { name: 'api-1' }, containers: [{ usage: { cpu: '50m', memory: '64Mi' } }] }] }) };
        }
        return {
          ok: true,
          json: async () => ({
            items: [
              {
                metadata: { name: 'api-1' },
                status: { phase: 'Running', containerStatuses: [
                  { ready: true, restartCount: 0, state: { running: { startedAt: '2026-12-01T11:00:00Z' } } },
                ] },
              },
              {
                metadata: { name: 'mysql-1' },
                status: { phase: 'Running', containerStatuses: [
                  {
                    ready: true,
                    restartCount: 2,
                    state: { running: { startedAt: '2026-12-01T10:00:00Z' } },
                    lastState: { terminated: { finishedAt: '2026-12-01T09:00:00Z' } },
                  },
                  { ready: true, restartCount: 0, state: { running: { startedAt: '2026-12-01T11:00:00Z' } } },
                ] },
              },
              {
                metadata: { name: 'worker-1' },
                status: { phase: 'Running', containerStatuses: [
                  { ready: false, restartCount: 3, lastState: { terminated: { finishedAt: '2026-12-01T11:30:00Z' } } },
                ] },
              },
            ],
          }),
        };
      }),
    );
    const pods = await fetchPods(conn, 'fcloud');
    expect(pods).toHaveLength(3);
    expect(pods![0]).toMatchObject({ name: 'api-1', cpuMillicores: 50, restarts: 0, lastRestartAt: null });
    expect(pods![1]).toMatchObject({ name: 'mysql-1', restarts: 2, cpuMillicores: null, lastRestartAt: '2026-12-01T10:00:00.000Z' });
    expect(pods![2]).toMatchObject({ name: 'worker-1', restarts: 3, ready: false, lastRestartAt: '2026-12-01T11:30:00.000Z' });
  });

  it('fetchSandbox 单列 Running 数量，配额用量缺失时用非终止 Pod 数展示占用', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('resourcequotas')) {
          return { ok: true, json: async () => ({ items: [{ spec: { hard: { pods: '4' } } }] }) };
        }
        return {
          ok: true,
          json: async () => ({
            items: [
              { status: { phase: 'Running' } },
              { status: { phase: 'Running' } },
              { status: { phase: 'Pending' } },
              { status: { phase: 'Succeeded' } },
              { status: { phase: 'Failed' } },
            ],
          }),
        };
      }),
    );
    expect(await fetchSandbox(conn, 'fcloud-sandbox')).toEqual({ running: 2, used: 3, quota: 4, capacityFull: null });
  });

  it('fetchSandbox 优先读取 ResourceQuota 已占用数', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const items = String(url).includes('resourcequotas')
        ? [{ spec: { hard: { pods: '4' } }, status: { used: { pods: '4' } } }]
        : [{ status: { phase: 'Running' } }, { status: { phase: 'Pending' } }];
      return { ok: true, json: async () => ({ items }) };
    }));
    expect(await fetchSandbox(conn, 'fcloud-sandbox')).toEqual({ running: 1, used: 4, quota: 4, capacityFull: true });
  });
});

describe('沙箱剩余配额', () => {
  const conn = { server: 'https://k8s.test', token: 'test-token' };
  const hard = {
    pods: '4',
    'requests.cpu': '1.5',
    'limits.cpu': '1500m',
    'requests.memory': '1.5Gi',
    'limits.memory': '1536Mi',
  };
  const ordinary = {
    metadata: { name: 'ordinary' },
    status: { phase: 'Running' },
    spec: { containers: [{ resources: {
      requests: { cpu: '100m', memory: '256Mi' },
      limits: { cpu: '500m', memory: '512Mi' },
    } }] },
  };
  const video = {
    ...ordinary,
    metadata: { name: 'video' },
    spec: { containers: [{ resources: {
      requests: { cpu: '100m', memory: '256Mi' },
      limits: { cpu: '1.5', memory: '1.5Gi' },
    } }] },
  };

  function mockSandboxResources(pods: unknown[], quotas: unknown[]) {
    const fetch = vi.fn(async (url: string) => {
      const items = String(url).includes('/resourcequotas') ? quotas : pods;
      return { ok: true, json: async () => ({ items }) };
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  it.each([
    { label: '3 个普通沙箱', pods: [ordinary, ordinary, ordinary], cpu: '1500m', memory: '1.5Gi', full: true },
    { label: '1 个视频沙箱', pods: [video], cpu: '1.5', memory: '1536Mi', full: true },
    { label: '2 个普通沙箱', pods: [ordinary, ordinary], cpu: '1', memory: '1Gi', full: false },
  ])('$label，容量已满为 $full', async ({ pods, cpu, memory, full }) => {
    const used = {
      pods: String(pods.length),
      'requests.cpu': `${100 * pods.length}m`,
      'limits.cpu': cpu,
      'requests.memory': `${256 * pods.length}Mi`,
      'limits.memory': memory,
    };
    const fetch = mockSandboxResources(pods, [{ spec: { hard }, status: { used } }]);
    expect(await fetchSandbox(conn, 'fcloud-sandbox')).toEqual({
      running: pods.length, used: pods.length, quota: 4, capacityFull: full,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { resource: 'pods', hard: '4', used: '4' },
    { resource: 'requests.cpu', hard: '1.5', used: '1450m' },
    { resource: 'limits.cpu', hard: '1.5', used: '1250m' },
    { resource: 'requests.memory', hard: '1.5Gi', used: '1400Mi' },
    { resource: 'limits.memory', hard: '1536Mi', used: '1100Mi' },
  ])('$resource 单独不够容纳下一个沙箱时判满', async ({ resource, hard, used }) => {
    mockSandboxResources([ordinary], [{ spec: { hard: { [resource]: hard } }, status: { used: { [resource]: used } } }]);
    expect(await fetchSandbox(conn, 'fcloud-sandbox')).toMatchObject({ capacityFull: true });
  });

  it.each([
    { hard: '1e9', used: '750000k', demand: '3e8', full: true },
    { hard: '1000000k', used: '75e7', demand: '250000k', full: false },
  ])('内存配额 $hard、用量 $used、需求 $demand 时，容量已满为 $full', async ({ hard, used, demand, full }) => {
    const pod = {
      ...ordinary,
      spec: { containers: [{ resources: { limits: { cpu: '500m', memory: demand } } }] },
    };
    mockSandboxResources([pod], [{
      spec: { hard: { 'limits.memory': hard } },
      status: { used: { 'limits.memory': used } },
    }]);
    expect(await fetchSandbox(conn, 'fcloud-sandbox')).toMatchObject({ capacityFull: full });
  });

  it('只用最小的 Running 沙箱的整组需求，不混用其他沙箱的 requests 或 limits', async () => {
    const largeLowRequest = {
      ...video,
      spec: { containers: [{ resources: {
        limits: { cpu: '1500m', memory: '1536Mi' },
        requests: { cpu: '50m', memory: '128Mi' },
      } }] },
    };
    mockSandboxResources([largeLowRequest, ordinary], [{
      spec: { hard: { 'requests.cpu': '1', 'limits.cpu': '1.5' } },
      status: { used: { 'requests.cpu': '950m', 'limits.cpu': '1' } },
    }]);
    expect(await fetchSandbox(conn, 'fcloud-sandbox')).toMatchObject({ capacityFull: true });
  });

  it('按对象检查配额，其中一个对象不足即可判满', async () => {
    mockSandboxResources([ordinary], [
      { spec: { hard: { pods: '10' } }, status: { used: { pods: '1' } } },
      { spec: { hard: { pods: '1' } }, status: { used: { pods: '1' } } },
    ]);
    expect(await fetchSandbox(conn, 'fcloud-sandbox')).toMatchObject({ capacityFull: true });
  });

  it('没有 Running 沙箱时不判满，即使 Pending 已用完配额', async () => {
    const pending = { ...ordinary, status: { phase: 'Pending' } };
    mockSandboxResources([pending], [{ spec: { hard: { pods: '1' } }, status: { used: { pods: '1' } } }]);
    expect(await fetchSandbox(conn, 'fcloud-sandbox')).toEqual({ running: 0, used: 1, quota: 1, capacityFull: false });
  });

  it.each([undefined, 'unknown', '-1'])('已用 CPU 为 %s 且没有已知限制超额时，容量未知', async (cpu) => {
    mockSandboxResources([ordinary], [{
      spec: { hard: { pods: '4', 'limits.cpu': '1500m' } },
      status: { used: { pods: '1', 'limits.cpu': cpu } },
    }]);
    expect(await fetchSandbox(conn, 'fcloud-sandbox')).toMatchObject({ capacityFull: null });
  });

  it.each(['m', '-0.1m'])('无效的 CPU 上限 %s 不判满', async (cpu) => {
    mockSandboxResources([ordinary], [{
      spec: { hard: { 'limits.cpu': cpu } },
      status: { used: { 'limits.cpu': '500m' } },
    }]);
    expect(await fetchSandbox(conn, 'fcloud-sandbox')).toMatchObject({ capacityFull: null });
  });

  it('配额中存在未知用量，但另一项上限已被触及，仍判满', async () => {
    mockSandboxResources([ordinary], [{
      spec: { hard: { pods: '4', 'limits.cpu': '1500m' } },
      status: { used: { 'limits.cpu': '1500m' } },
    }]);
    expect(await fetchSandbox(conn, 'fcloud-sandbox')).toMatchObject({ capacityFull: true });
  });
});

describe('fetchQueues：AMQP 不可用 → null', () => {
  it('没有 amqpUrl → null', async () => {
    expect(await fetchQueues(undefined, QUEUE_NAMES)).toBeNull();
  });

  it('连不上 broker → null（不抛错）', async () => {
    // 指向一个必定连不上的端口
    expect(await fetchQueues('amqp://guest:guest@127.0.0.1:1', QUEUE_NAMES)).toBeNull();
  }, 15000);

  it('队列名与契约一致', () => {
    expect(QUEUE_NAMES).toEqual(['fcloud.tasks', 'fcloud.render', 'fcloud.retry']);
  });
});

describe('fetchStorage：MySQL 不可用 → null', () => {
  it('查询抛错时返回 null', async () => {
    const mysql = { execute: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) } as unknown as Pool;
    expect(await fetchStorage(mysql)).toBeNull();
  });

  it('正常时解析数字字符串', async () => {
    const mysql = {
      execute: vi.fn().mockResolvedValue([[{ mysql_bytes: '1048576', artifact_bytes: 2048 }]]),
    } as unknown as Pool;
    expect(await fetchStorage(mysql)).toEqual({ mysqlBytes: 1_048_576, artifactBytes: 2048 });
  });

  it('返回负数 / 非整数 → null', async () => {
    const mysql = {
      execute: vi.fn().mockResolvedValue([[{ mysql_bytes: '-1', artifact_bytes: '1.5' }]]),
    } as unknown as Pool;
    expect(await fetchStorage(mysql)).toEqual({ mysqlBytes: null, artifactBytes: null });
  });
});

describe('collectSystem：全路不可用的完整快照', () => {
  it('k8s / AMQP / MySQL 全挂 → 所有字段 null 但对象完整', async () => {
    const mysql = { execute: vi.fn().mockRejectedValue(new Error('down')) } as unknown as Pool;
    const snapshot = await collectSystem({
      mysql,
      amqpUrl: undefined,
      namespaces: { app: 'fcloud', sandbox: 'fcloud-sandbox' },
      k8s: null,
      now: () => 1_700_000_000_000,
    });
    expect(snapshot.node).toBeNull();
    expect(snapshot.pods).toBeNull();
    expect(snapshot.sandbox).toBeNull();
    expect(snapshot.queues).toBeNull();
    expect(snapshot.storage).toBeNull();
    expect(snapshot.alerts).toEqual([
      { severity: 'info', message: '暂时无法获取部分系统数据（节点、Pod、沙箱配额、队列、存储）' },
    ]);
    expect(snapshot.fetchedAt).toBe(new Date(1_700_000_000_000).toISOString());
  });

  it('10 秒内重复调用走缓存（不再打 MySQL）', async () => {
    let clock = 1_700_000_000_000;
    const execute = vi.fn().mockResolvedValue([[{ mysql_bytes: '100', artifact_bytes: '200' }]]);
    const mysql = { execute } as unknown as Pool;
    const deps = {
      mysql,
      namespaces: { app: 'fcloud', sandbox: 'fcloud-sandbox' },
      k8s: null as null,
      now: () => clock,
    };

    const first = await collectSystem(deps);
    expect(execute).toHaveBeenCalledTimes(1);

    clock += SYSTEM_CACHE_MS - 1;
    const cached = await collectSystem(deps);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(cached).toBe(first); // 同一个对象，没重新采集

    clock += 2; // 超过 10 秒
    await collectSystem(deps);
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
