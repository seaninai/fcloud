// 沙箱等就绪的单测（issue #66）——用假 k8s API + 假时钟，不碰真集群。
//
// 覆盖 issue 要求的三条：
//   1. Pod 正在拉镜像（ContainerCreating + Pulling 事件）→ 超过 120s 继续等，最终就绪
//   2. 不是拉镜像的慢（一直 Pending）→ 120s 超时
//   3. 拉镜像超过 imagePullTimeoutMs → 超时（而不是无限等）
// 另加：拉镜像失败仍然立即失败（issue 第 3 条「别改坏」）、进度提示的文案与间隔。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxCapacityError } from '@fcloud/shared';
import { K8sSandbox, K8sSandboxDriver, OWNER_GONE_THRESHOLD_MS, OWNER_HEARTBEAT_LOST_SENTINEL_MS, type SandboxPodLike } from './k8s.js';
import { SandboxLostError, SandboxReadyTimeoutError } from './errors.js';
import { K8sApiError, type K8sApi, type K8sEvent, type PodLike } from './k8s-api.js';

interface FakeStep {
  pod: PodLike;
  events: K8sEvent[];
}

/** 假 API：第 n 次 GET Pod 返回 stepFor(n)；事件取自同一步。 */
function fakeApi(stepFor: (poll: number) => FakeStep) {
  let poll = 0;
  let current: FakeStep = stepFor(0);
  const calls: string[] = [];
  const api = {
    created: 0,
    deleted: 0,
    get polls() {
      return poll;
    },
    get calls() {
      return calls;
    },
    podPath(namespace: string, pod?: string, query?: string) {
      const base = `/api/v1/namespaces/${namespace}/pods`;
      return `${pod === undefined ? base : `${base}/${pod}`}${query ? `?${query}` : ''}`;
    },
    async request(method: string, path: string) {
      calls.push(`${method} ${path}`);
      if (method === 'POST') {
        api.created += 1;
        return { metadata: { name: 'sbx-x' } };
      }
      if (method === 'DELETE') {
        api.deleted += 1;
        return {};
      }
      current = stepFor(poll);
      poll += 1;
      return current.pod;
    },
    async podEvents() {
      return current.events;
    },
  };
  return api;
}

const notReady: PodLike = { status: { phase: 'Pending', containerStatuses: [{ ready: false, state: { waiting: { reason: 'ContainerCreating' } } }] } };
const ready: PodLike = { status: { phase: 'Running', containerStatuses: [{ ready: true }] } };

const pullingEvent = (message = 'Pulling image "ghcr.io/seaninai/fcloud-sandbox:xxx"'): K8sEvent[] => [
  { reason: 'Pulling', message },
];

/**
 * 用假时钟等 promise 结束：每次推进 tickMs，直到 settle。
 * 目的是让「超过 120s」这类用例在毫秒内跑完，而不是真的等两分钟。
 */
async function drive<T>(p: Promise<T>, opts: { tickMs: number; maxTicks: number }): Promise<T> {
    let settled = false;
    let failed: unknown;
    let value: T | undefined;
    p.then(
      (v) => {
        value = v;
        settled = true;
      },
      (e: unknown) => {
        failed = e;
        settled = true;
      },
    );
    for (let i = 0; i < opts.maxTicks && !settled; i += 1) {
      await vi.advanceTimersByTimeAsync(opts.tickMs);
    }
    if (!settled) throw new Error(`假时钟推进了 ${opts.maxTicks} 次（每次 ${opts.tickMs}ms），promise 仍未结束`);
    if (failed) throw failed;
    return value as T;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('waitReady：认出「正在拉镜像」就延长等待（issue #66 第 1 条）', () => {
  it('拉镜像超过 120s 仍在等，200s 后就绪：不判超时，并有进度提示', async () => {
    // 前 200 次轮询都在拉镜像，之后才 Running：远超过旧的 120s
    const api = fakeApi((n) => (n < 200 ? { pod: notReady, events: pullingEvent() } : { pod: ready, events: [] }));
    const progress: string[] = [];
    const driver = new K8sSandboxDriver({
      api: api as unknown as K8sApi,
      image: 'ghcr.io/x/sandbox:test',
      readyTimeoutMs: 120_000,
      imagePullTimeoutMs: 900_000,
      progressEveryMs: 30_000,
      pollIntervalMs: 1000,
    });

    const sandbox = await drive(driver.create({ taskId: 'T1', profile: 'build', onProgress: (m) => void progress.push(m) }), {
      tickMs: 1000,
      maxTicks: 400,
    });

    expect(sandbox.id).toBe('sbx-t1');
    expect(api.polls).toBe(201); // 真的轮询了 201 次 ≈ 200 秒，超过 120s
    // 第一条是「首次准备运行环境…」，之后每 30 秒一条
    expect(progress[0]).toContain('首次准备运行环境');
    expect(progress[0]).toContain('下载沙箱镜像');
    expect(progress.filter((m) => m.includes('已等')).length).toBeGreaterThanOrEqual(5);
    // 就绪后再补一条，别停在「正在下载」
    expect(progress.at(-1)).toContain('运行环境已就绪');
  });

  it('拉镜像期间每次提示间隔不小于 progressEveryMs（不刷屏）', async () => {
    // 用「提示时刻」推算间隔：这里靠轮询次数间接验证（每 30 次轮询 ≈ 30 秒才发一条）
    const api = fakeApi((n) => (n < 95 ? { pod: notReady, events: pullingEvent() } : { pod: ready, events: [] }));
    const progress: string[] = [];
    const driver = new K8sSandboxDriver({
      api: api as unknown as K8sApi,
      image: 'i',
      readyTimeoutMs: 120_000,
      imagePullTimeoutMs: 900_000,
      progressEveryMs: 30_000,
      pollIntervalMs: 1000,
    });
    await drive(driver.create({ taskId: 'T2', profile: 'build', onProgress: (m) => void progress.push(m) }), {
      tickMs: 1000,
      maxTicks: 400,
    });
    // 95 秒：首次 1 条 + 30s/60s/90s 三条 + 就绪 1 条 = 5 条（旧实现会一次都不发或发 95 条）
    expect(progress).toHaveLength(5);
    expect(progress[1]).toContain('已等 30');
    expect(progress[2]).toContain('已等 60');
  });
});

describe('waitReady：不是拉镜像的慢照旧 120s 超时（issue #66 第 2 条的反面）', () => {
  it('一直 ContainerCreating 但没有拉镜像事件 → 120s 抛 SandboxReadyTimeoutError', async () => {
    const api = fakeApi(() => ({ pod: notReady, events: [] }));
    const driver = new K8sSandboxDriver({
      api: api as unknown as K8sApi,
      image: 'i',
      readyTimeoutMs: 120_000,
      imagePullTimeoutMs: 900_000,
      pollIntervalMs: 1000,
    });

    const err = await drive(driver.create({ taskId: 'T3', profile: 'build' }), { tickMs: 1000, maxTicks: 400 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SandboxReadyTimeoutError);
    expect((err as Error).name).toBe('SandboxReadyTimeoutError');
    // 原始原因留给日志：说清等了多少秒、Pod 停在哪个相位
    expect((err as Error).message).toContain('120');
    expect((err as Error).message).toContain('ContainerCreating');
    expect(api.polls).toBeLessThanOrEqual(121);
    expect(api.deleted).toBe(1); // 超时后把半成品 Pod 删掉，别占配额
  });

  it('一直 Pending 且调度不上 → 仍然按容量不足（任务回队列，不算失败）', async () => {
    const unschedulable: FakeStep = {
      pod: {
        status: {
          phase: 'Pending',
          conditions: [{ type: 'PodScheduled', status: 'False', message: '0/1 nodes are available: 1 Insufficient cpu.' }],
        },
      },
      events: [],
    };
    const api = fakeApi(() => unschedulable);
    const driver = new K8sSandboxDriver({
      api: api as unknown as K8sApi,
      image: 'i',
      readyTimeoutMs: 120_000,
      pollIntervalMs: 1000,
    });
    const err = await drive(driver.create({ taskId: 'T4', profile: 'render' }), { tickMs: 1000, maxTicks: 400 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SandboxCapacityError);
    expect((err as Error).message).toContain('排不上节点');
  });
});

describe('waitReady：拉镜像超过 imagePullTimeoutMs 才超时（issue #66 第 3 条）', () => {
  it('一直拉镜像、到点仍未完成 → 超时，不再无限等', async () => {
    const api = fakeApi(() => ({ pod: notReady, events: pullingEvent() }));
    const driver = new K8sSandboxDriver({
      api: api as unknown as K8sApi,
      image: 'i',
      readyTimeoutMs: 120_000,
      imagePullTimeoutMs: 300_000, // 5 分钟，测试里用短一点的
      pollIntervalMs: 1000,
    });

    const err = await drive(driver.create({ taskId: 'T5', profile: 'build' }), { tickMs: 1000, maxTicks: 1000 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SandboxReadyTimeoutError);
    // 原始原因说清是「拉镜像」而不是笼统的未就绪
    expect((err as Error).message).toContain('镜像下载超过');
    expect((err as Error).message).toContain('拉镜像=true');
    expect(api.polls).toBeLessThanOrEqual(301);
  });

  it('imagePullTimeoutMs 比 readyTimeoutMs 小时以 readyTimeoutMs 为准（不会比原来更短）', async () => {
    const api = fakeApi(() => ({ pod: notReady, events: pullingEvent() }));
    const driver = new K8sSandboxDriver({
      api: api as unknown as K8sApi,
      image: 'i',
      readyTimeoutMs: 120_000,
      imagePullTimeoutMs: 1_000,
      pollIntervalMs: 1000,
    });
    const err = await drive(driver.create({ taskId: 'T6', profile: 'build' }), { tickMs: 1000, maxTicks: 400 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SandboxReadyTimeoutError);
    expect(api.polls).toBeGreaterThan(119); // 仍然等满 120s
  });

  it('镜像拉完（Pulled）但容器一直不 ready → 从拉完起算 120s 就超时，不白等 15 分钟', async () => {
    // 前 10 次在拉镜像，第 11 次起事件里出现 Pulled（拉完了），容器随后一直没 ready
    const api = fakeApi((n) => ({
      pod: notReady,
      events: n < 10 ? [{ reason: 'Pulling', message: 'Pulling image "i"' }] : [{ reason: 'Pulled', message: 'Successfully pulled image "i"' }],
    }));
    const progress: string[] = [];
    const driver = new K8sSandboxDriver({
      api: api as unknown as K8sApi,
      image: 'i',
      readyTimeoutMs: 120_000,
      imagePullTimeoutMs: 900_000,
      progressEveryMs: 30_000,
      pollIntervalMs: 1000,
    });

    const err = await drive(
      driver.create({ taskId: 'T6b', profile: 'build', onProgress: (m) => void progress.push(m) }),
      { tickMs: 1000, maxTicks: 600 },
    ).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(SandboxReadyTimeoutError);
    // 10 秒拉完 + 收回后的 120 秒 ≈ 130 次轮询（不是 900 次）
    expect(api.polls).toBeLessThanOrEqual(140);
    expect((err as Error).message).toContain('镜像已下载完成');
    // 收回时给用户一句话，别停留在「正在下载」
    expect(progress).toContain('运行环境镜像已下载完成，正在启动…');
  });
});

describe('拉镜像失败仍然立即失败（issue #66：已有逻辑别改坏）', () => {
  it('ErrImagePull → 第一次轮询就抛，不等 120s', async () => {
    const errPull: FakeStep = {
      pod: { status: { phase: 'Pending', containerStatuses: [{ ready: false, state: { waiting: { reason: 'ErrImagePull', message: 'pull access denied' } } }] } },
      events: [{ reason: 'Failed', message: 'Failed to pull image "i": pull access denied' }],
    };
    const api = fakeApi(() => errPull);
    const driver = new K8sSandboxDriver({ api: api as unknown as K8sApi, image: 'i', readyTimeoutMs: 120_000, pollIntervalMs: 1000 });
    const err = await drive(driver.create({ taskId: 'T7', profile: 'build' }), { tickMs: 1000, maxTicks: 10 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('ErrImagePull');
    expect(api.polls).toBe(1); // 没再等
  });

  it('ImagePullBackOff / CreateContainerConfigError 也一样立即失败', async () => {
    for (const reason of ['ImagePullBackOff', 'CreateContainerConfigError', 'InvalidImageName']) {
      const api = fakeApi(() => ({
        pod: { status: { phase: 'Pending', containerStatuses: [{ ready: false, state: { waiting: { reason } } }] } },
        events: [],
      }));
      const driver = new K8sSandboxDriver({ api: api as unknown as K8sApi, image: 'i', readyTimeoutMs: 120_000, pollIntervalMs: 1000 });
      const err = await drive(driver.create({ taskId: 'T8', profile: 'build' }), { tickMs: 1000, maxTicks: 10 }).then(
        () => null,
        (e: unknown) => e,
      );
      expect((err as Error).message).toContain(reason);
      expect(api.polls).toBe(1);
    }
  });
});

describe('事件读不到也不影响等待（RBAC 没配 / API 抖动）', () => {
  it('podEvents 抛错 → 当作没有事件，照旧 120s 超时而不是崩溃', async () => {
    const api = fakeApi(() => ({ pod: notReady, events: [] }));
    api.podEvents = async () => {
      throw new Error('403 forbidden');
    };
    const driver = new K8sSandboxDriver({ api: api as unknown as K8sApi, image: 'i', readyTimeoutMs: 60_000, pollIntervalMs: 1000 });
    const err = await drive(driver.create({ taskId: 'T9', profile: 'build' }), { tickMs: 1000, maxTicks: 200 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SandboxReadyTimeoutError);
  });
});

describe('沙箱失联的保险：连续 3 次 exec 连接失败也当作沙箱没了（2026-12 事故第 5 条）', () => {
  /**
   * 假 api：exec 一直抛「连接失败」，GET Pod 一直抛 500（模拟 k8s API 本身抖了）。
   * 这种情况 podState() 只能返回 'unknown'（查不到 = 判不了死活），
   * 但同一个已经消失的沙箱会被 agent 反复重试十几分钟 —— 所以要有连续计数这道保险。
   */
  function connectionFailureApi(opts: { podRunning?: boolean } = {}) {
    const state = { execs: 0, gets: 0 };
    const api = {
      podPath(namespace: string, pod?: string) {
        return `/api/v1/namespaces/${namespace}/pods${pod === undefined ? '' : `/${pod}`}`;
      },
      async request(method: string) {
        if (method === 'DELETE') return {};
        state.gets += 1;
        // podRunning=true 模拟「Pod 真的还在跑」；否则模拟 k8s API 本身报错（查不到状态）
        if (opts.podRunning === true) return { status: { phase: 'Running' } };
        throw new K8sApiError(500, 'Internal error');
      },
      async exec() {
        state.execs += 1;
        throw new Error('exec 连接失败：Received network error or non-101 status code');
      },
    };
    return { api: api as unknown as K8sApi, state };
  }

  it('Pod 查不到（API 报错）时：前两次是普通错误，第三次改报 SandboxLostError', async () => {
    const { api, state } = connectionFailureApi();
    const sandbox = new K8sSandbox(api, 'fcloud-sandbox', 'sbx-task-1-a1', 300_000);

    await expect(sandbox.exec('ls')).rejects.toThrow('exec 连接失败');
    await expect(sandbox.exec('ls')).rejects.toThrow('exec 连接失败');
    // 第三次：连续三次连不上 → 认定沙箱没了（即使 Pod 状态查不到）
    await expect(sandbox.exec('ls')).rejects.toBeInstanceOf(SandboxLostError);
    expect(state.execs).toBe(3);
  });

  it('中间成功一次就清零：再失败两次不会误报失联', async () => {
    const { api } = connectionFailureApi();
    let fail = true;
    const sandbox = new K8sSandbox(api, 'fcloud-sandbox', 'sbx-task-1-a1', 300_000);
    // 先把「命令真能跑成功」伪装出来（同一个实例只换 exec 行为）
    (sandbox as unknown as { run: unknown }).run = async () => {
      if (fail) throw new Error('exec 连接失败：Received network error or non-101 status code');
      return { stdout: Buffer.from(''), stderr: Buffer.from(''), status: { status: 'Success' } };
    };

    await expect(sandbox.exec('ls')).rejects.toThrow('exec 连接失败');
    await expect(sandbox.exec('ls')).rejects.toThrow('exec 连接失败');
    // 活着的沙箱做成功一次命令 → 计数清零
    fail = false;
    await expect(sandbox.exec('ls')).resolves.toMatchObject({ exitCode: 0 });
    fail = true;
    await expect(sandbox.exec('ls')).rejects.toThrow('exec 连接失败');
    await expect(sandbox.exec('ls')).rejects.toThrow('exec 连接失败');
  });

  it('Pod 确实还在跑（Running）时，单纯网络抖动不会误判为失联', async () => {
    const { api } = connectionFailureApi({ podRunning: true });
    const sandbox = new K8sSandbox(api, 'fcloud-sandbox', 'sbx-task-1-a1', 300_000);
    // Running 的 Pod 不可能「没了」：四次失败后仍然只是普通连接错误
    for (let i = 0; i < 4; i += 1) {
      await expect(sandbox.exec('ls')).rejects.not.toBeInstanceOf(SandboxLostError);
    }
  });
});

//
// 下面是审查阻塞项 5 的后两条：
//   A. reap 删 Pod 遇到 409（uid 已不匹配 = Pod 被替换）不能抛死整轮清理；
//   B. Redis 重启 / 清空后心跳键瞬时全消失，不能当场判定「主人已经死了 5 分钟」而误杀活跃沙箱。
// 两者都用假 k8s API + 显式传入的假时钟（不连真集群、不等真时间）。

/** 假 k8s API：只实现 reapStale 需要的 list / DELETE，可按名字指定删除要失败的状态码。 */
function reapApi(opts: { pods: SandboxPodLike[]; deleteFails?: Record<string, number> }) {
  const deletes: Array<{ name: string; uid?: string }> = [];
  const api = {
    deletes,
    podPath(namespace: string, name?: string) {
      const base = `/api/v1/namespaces/${namespace}/pods`;
      return name ? `${base}/${name}` : base;
    },
    async request(method: string, path: string, body?: unknown) {
      if (method === 'GET') {
        return {
          items: opts.pods.map((p) => ({
            metadata: { name: p.name, creationTimestamp: p.createdAt, labels: p.labels ?? {}, uid: p.uid },
            status: { phase: p.phase ?? 'Running' },
          })),
        };
      }
      const name = path.split('/').pop() ?? '';
      const pre = (body as { preconditions?: { uid?: string } } | undefined)?.preconditions;
      deletes.push({ name, ...(pre?.uid ? { uid: pre.uid } : {}) });
      const status = opts.deleteFails?.[name];
      if (status !== undefined) {
        // 409 的真实原文就是 Precondition failed: UID in precondition
        throw new K8sApiError(status, status === 409 ? 'Precondition failed: UID in precondition' : 'boom');
      }
      return {};
    },
  };
  return api;
}

/** 只给 reap 用的驱动。 */
function reapDriver(api: ReturnType<typeof reapApi>, extra: { workerOwnerGoneMs?: number } = {}) {
  return new K8sSandboxDriver({
    api: api as unknown as K8sApi,
    namespace: 'ns',
    image: 'img',
    maxLifetimeSeconds: 3600,
    ...extra,
  });
}

/** 读驱动内部的「首次观测到心跳缺失」表（用来验证记录会被清理、不无限增长）。 */
function observationTable(drv: K8sSandboxDriver): Map<string, number> {
  return (drv as unknown as { ownerMissingSince: Map<string, number> }).ownerMissingSince;
}

/** 足够大的 maxAgeMs：让「owner 消失」成为唯一可能命中的原因（不被存活时长抢走）。 */
const HUGE_AGE = 365 * 24 * 3600_000;

describe('reapStale：删 Pod 遇到 409（uid 已被替换）只跳过，不中断整轮', () => {
  it('deletePod 拿 409 → 不抛错，返回 skipped / uid-mismatch', async () => {
    const now = Date.parse('2026-12-19T00:00:00Z');
    const api = reapApi({
      pods: [{ name: 'sbx-replaced', phase: 'Failed', createdAt: new Date(now - 1_000).toISOString(), uid: 'old-uid' }],
      deleteFails: { 'sbx-replaced': 409 },
    });
    const drv = reapDriver(api);
    const res = await (
      drv as unknown as { deletePod(name: string, uid?: string): Promise<{ deleted: boolean; skipped: boolean; reason?: string }> }
    ).deletePod('sbx-replaced', 'old-uid');
    expect(res).toEqual({ deleted: false, skipped: true, reason: 'uid-mismatch' });
  });

  it('整轮 reap：前一个 Pod 删除被 409 拒 → 不抛错，后面的遗留沙箱照样清理', async () => {
    const now = Date.parse('2026-12-19T00:00:00Z');
    const pods: SandboxPodLike[] = [
      { name: 'sbx-replaced', phase: 'Failed', createdAt: new Date(now - 1_000).toISOString(), uid: 'old-uid' },
      { name: 'sbx-legacy', phase: 'Failed', createdAt: new Date(now - 1_000).toISOString(), uid: 'uid-legacy' },
    ];
    const api = reapApi({ pods, deleteFails: { 'sbx-replaced': 409 } });
    const drv = reapDriver(api);
    // 关键：如果没有捕获 409，这里会抛错而不是返回数组
    const removed = await drv.reapStale(HUGE_AGE, { now });
    expect(removed).toEqual(['sbx-legacy']); // 被替换的那个不算「删掉了」
    // 两个都发了 DELETE，说明 409 之后没有中断
    expect(api.deletes.map((d) => d.name)).toEqual(['sbx-replaced', 'sbx-legacy']);
  });
});

describe('reapStale：Redis 重启后心跳键瞬失 → 按本进程首次观测累计，不误杀', () => {
  const t0 = Date.parse('2026-12-19T00:00:00Z');
  const gone = 120_000; // = workerOwnerGoneMs
  const livePod: SandboxPodLike = {
    name: 'sbx-live',
    createdAt: new Date(t0 - 60_000).toISOString(),
    uid: 'uid-live',
    labels: { 'fcloud.dev/worker': 'w1' },
  };

  /** Redis 刚重启：两个键都没了 → main.ts 的 ownerGoneMs 只能返回哨兵值。 */
  function restarted() {
    const api = reapApi({ pods: [livePod] });
    const drv = reapDriver(api, { workerOwnerGoneMs: gone });
    drv.ownerAlive = async () => false;
    drv.ownerGoneMs = async () => OWNER_HEARTBEAT_LOST_SENTINEL_MS;
    return { api, drv };
  }

  it('第一次观测到心跳全失 → 不删；累计超过 workerOwnerGoneMs 才删', async () => {
    const { api, drv } = restarted();
    // 第 1 轮：只是记下时间，绝不能删（旧实现会在这里误杀）
    expect(await drv.reapStale(HUGE_AGE, { now: t0 })).toEqual([]);
    expect(api.deletes).toEqual([]);
    expect(observationTable(drv).size).toBe(1);
    // 第 2 轮：还差 1ms 不到阈值 → 仍不删
    expect(await drv.reapStale(HUGE_AGE, { now: t0 + gone - 1 })).toEqual([]);
    expect(api.deletes).toEqual([]);
    // 第 3 轮：累计够阈值 → 删（崩溃 worker 的沙箱最终还是要回收）
    expect(await drv.reapStale(HUGE_AGE, { now: t0 + gone })).toEqual(['sbx-live']);
    expect(api.deletes).toEqual([{ name: 'sbx-live', uid: 'uid-live' }]);
    // 删掉后观察记录也清掉，不会无限增长
    expect(observationTable(drv).size).toBe(0);
  });

  it('心跳在窗口内恢复 → 观察记录被清掉，不删；之后再失也重新起算', async () => {
    const { api, drv } = restarted();
    let alive = false;
    drv.ownerAlive = async () => alive;
    // t0 观测到缺失
    expect(await drv.reapStale(HUGE_AGE, { now: t0 })).toEqual([]);
    expect(observationTable(drv).size).toBe(1);
    // 窗口内 worker 重新写回心跳（Redis 重启后一个心跳周期内就会恢复）→ 不删，且记录被清掉
    alive = true;
    expect(await drv.reapStale(HUGE_AGE, { now: t0 + gone / 2 })).toEqual([]);
    expect(api.deletes).toEqual([]);
    expect(observationTable(drv).size).toBe(0);
    // 心跳又消失：从这一刻重新起算，不能沿用 t0（否则会立刻删掉）
    alive = false;
    const t1 = t0 + gone / 2;
    expect(await drv.reapStale(HUGE_AGE, { now: t1 })).toEqual([]);
    expect(await drv.reapStale(HUGE_AGE, { now: t1 + gone - 1 })).toEqual([]);
    expect(await drv.reapStale(HUGE_AGE, { now: t1 + gone })).toEqual(['sbx-live']);
  });

  it('有真实 lastbeat 但已过期 → 仍然按过期删除（防「一律不删」）', async () => {
    const api = reapApi({ pods: [livePod] });
    const drv = reapDriver(api); // 默认阈值 OWNER_GONE_THRESHOLD_MS
    drv.ownerAlive = async () => false;
    // lastbeat 键还在，算出「已经静了 3 分钟」（< 哨兵 300s，是真实证据）
    drv.ownerGoneMs = async () => 3 * 60_000;
    // 第一次就删：不需要观察表再等一个窗口
    expect(await drv.reapStale(HUGE_AGE, { now: t0 })).toEqual(['sbx-live']);
    expect(api.deletes).toEqual([{ name: 'sbx-live', uid: 'uid-live' }]);
    expect(observationTable(drv).size).toBe(0);
    // 3 分钟 > 默认阈值 2 分钟，这个前提本身要有断言钉住
    expect(3 * 60_000).toBeGreaterThan(OWNER_GONE_THRESHOLD_MS);
  });
});
