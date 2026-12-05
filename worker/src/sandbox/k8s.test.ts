// 沙箱等就绪的单测（issue #66）——用假 k8s API + 假时钟，不碰真集群。
//
// 覆盖 issue 要求的三条：
//   1. Pod 正在拉镜像（ContainerCreating + Pulling 事件）→ 超过 120s 继续等，最终就绪
//   2. 不是拉镜像的慢（一直 Pending）→ 120s 超时
//   3. 拉镜像超过 imagePullTimeoutMs → 超时（而不是无限等）
// 另加：拉镜像失败仍然立即失败（issue 第 3 条「别改坏」）、进度提示的文案与间隔。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxCapacityError } from '@fcloud/shared';
import { K8sSandboxDriver } from './k8s.js';
import { SandboxReadyTimeoutError } from './errors.js';
import type { K8sApi, K8sEvent, PodLike } from './k8s-api.js';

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
