import { describe, expect, it, vi } from 'vitest';
import { AlertDedupe, type DedupeStore } from './dedupe.js';
import { createAlertEngine } from './engine.js';
import type { SandboxOomIncident } from './rules.js';
import { SandboxFailureTracker } from './sandbox-failures.js';
import type { AlertK8sSource, AlertSchedulerDb } from './sources.js';
import type { AlertConfig } from './types.js';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const isoAgo = (ms: number): string => new Date(NOW - ms).toISOString();

const config = (over: Partial<AlertConfig> = {}): AlertConfig => ({
  enabled: true,
  webhookUrl: 'http://127.0.0.1/hook',
  webhookKind: 'generic',
  telegramChatId: '',
  issue: null,
  ...over,
});

class MemoryDedupeStore implements DedupeStore {
  readonly data = new Map<string, { expiresAt: number }>();
  now = NOW;
  fail = false;
  setCalls = 0;
  delCalls = 0;

  async set(key: string, _value: string, _ex: 'EX', ttlSeconds: number, _nx: 'NX'): Promise<'OK' | null> {
    this.setCalls += 1;
    if (this.fail) throw new Error('redis down');
    const current = this.data.get(key);
    if (current && current.expiresAt > this.now) return null;
    this.data.set(key, { expiresAt: this.now + ttlSeconds * 1000 });
    return 'OK';
  }

  async del(key: string): Promise<number> {
    this.delCalls += 1;
    return this.data.delete(key) ? 1 : 0;
  }
}

const makeDb = (over: Partial<AlertSchedulerDb> = {}): AlertSchedulerDb => ({
  getAlertTaskStats: vi.fn(async () => ({ failed: 0, done: 0 })),
  getStaleQueuedTasks: vi.fn(async () => []),
  ...over,
});

const makeK8s = (over: Partial<AlertK8sSource> = {}): AlertK8sSource => ({
  oomIncidents: vi.fn(async () => []),
  backupSnapshot: vi.fn(async () => ({ cronJob: null, jobs: [] })),
  pvcUsage: vi.fn(async () => null),
  ...over,
});

function recordingFetch(respond: () => Response | Promise<Response>): {
  impl: typeof fetch;
  calls: Array<{ url: string; init: RequestInit | undefined }>;
  textAt(index?: number): string;
} {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return respond();
  }) as typeof fetch;
  return {
    impl,
    calls,
    textAt(index = 0): string {
      const body = calls[index]?.init?.body;
      return (JSON.parse(String(body)) as { text: string }).text;
    },
  };
}

const makeLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('告警引擎', () => {
  it('URL 为空（enabled=false）时零调用：不查库、不碰 K8s、不写 Redis、不发 HTTP', async () => {
    const db = makeDb();
    const k8s = makeK8s();
    const store = new MemoryDedupeStore();
    const fetch = recordingFetch(() => new Response('', { status: 200 }));
    const tracker = new SandboxFailureTracker();
    tracker.recordFailure(new Error('boom'), NOW);
    tracker.recordFailure(new Error('boom'), NOW);
    tracker.recordFailure(new Error('boom'), NOW);
    const engine = createAlertEngine({
      config: config({ enabled: false, webhookUrl: '' }),
      db,
      k8s,
      failures: tracker,
      dedupe: new AlertDedupe(store),
      logger: makeLogger(),
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    const result = await engine.runOnce();
    expect(result).toEqual({ enabled: false, sent: [], suppressed: 0, errors: 0 });
    expect(db.getAlertTaskStats).not.toHaveBeenCalled();
    expect(db.getStaleQueuedTasks).not.toHaveBeenCalled();
    expect(k8s.oomIncidents).not.toHaveBeenCalled();
    expect(k8s.backupSnapshot).not.toHaveBeenCalled();
    expect(k8s.pvcUsage).not.toHaveBeenCalled();
    expect(store.setCalls).toBe(0);
    expect(store.delCalls).toBe(0);
    expect(fetch.calls).toHaveLength(0);
  });

  it('失败率命中：发一条中文消息，含失败数 / 总数 / 百分比', async () => {
    const fetch = recordingFetch(() => new Response('', { status: 200 }));
    const engine = createAlertEngine({
      config: config(),
      db: makeDb({ getAlertTaskStats: vi.fn(async () => ({ failed: 3, done: 7 })) }),
      failures: new SandboxFailureTracker(),
      dedupe: new AlertDedupe(new MemoryDedupeStore()),
      logger: makeLogger(),
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    const result = await engine.runOnce();
    expect(result.sent).toEqual(['failure_rate']);
    expect(fetch.calls).toHaveLength(1);
    expect(fetch.textAt()).toContain('失败 3 / 完成 10');
    expect(fetch.textAt()).toContain('30.0%');
  });

  it('同一类 30 分钟内只发一次；不同类各发一条且顺序稳定', async () => {
    const fetch = recordingFetch(() => new Response('', { status: 200 }));
    const dedupe = new AlertDedupe(new MemoryDedupeStore());
    const engine = createAlertEngine({
      config: config(),
      db: makeDb({
        getAlertTaskStats: vi.fn(async () => ({ failed: 3, done: 7 })),
        getStaleQueuedTasks: vi.fn(async () => [{ type: 'site', count: 2, oldestMinutes: 25 }]),
      }),
      failures: new SandboxFailureTracker(),
      dedupe,
      logger: makeLogger(),
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    const first = await engine.runOnce();
    expect(first.sent).toEqual(['failure_rate', 'queue_stuck']);
    const second = await engine.runOnce();
    expect(second.sent).toEqual([]);
    expect(second.suppressed).toBe(2);
    expect(fetch.calls).toHaveLength(2);
  });

  it('OOM 与建沙箱连续失败合并成同一类的一条消息', async () => {
    const fetch = recordingFetch(() => new Response('', { status: 200 }));
    const tracker = new SandboxFailureTracker();
    tracker.recordFailure(new Error('boom'), NOW - 60_000);
    tracker.recordFailure(new Error('boom'), NOW - 50_000);
    tracker.recordFailure(new Error('boom'), NOW - 40_000);
    const oom: SandboxOomIncident[] = [
      { pod: 'sbx-task-1', taskId: 'task-1', finishedAt: isoAgo(60_000), source: 'pod' },
    ];
    const engine = createAlertEngine({
      config: config(),
      db: makeDb(),
      k8s: makeK8s({ oomIncidents: vi.fn(async () => oom) }),
      failures: tracker,
      dedupe: new AlertDedupe(new MemoryDedupeStore()),
      logger: makeLogger(),
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    const result = await engine.runOnce();
    expect(result.sent).toEqual(['sandbox']);
    expect(fetch.textAt()).toContain('OOMKilled');
    expect(fetch.textAt()).toContain('连续失败 3 次');
  });

  it('发送 500 是明确失败：释放去重窗口，下一轮重试', async () => {
    let status = 500;
    const fetch = recordingFetch(() => new Response('', { status }));
    const dedupeStore = new MemoryDedupeStore();
    const engine = createAlertEngine({
      config: config(),
      db: makeDb({ getAlertTaskStats: vi.fn(async () => ({ failed: 3, done: 7 })) }),
      failures: new SandboxFailureTracker(),
      dedupe: new AlertDedupe(dedupeStore),
      logger: makeLogger(),
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    const first = await engine.runOnce();
    expect(first.sent).toEqual([]);
    expect(first.errors).toBe(1);

    status = 200;
    const second = await engine.runOnce();
    expect(second.sent).toEqual(['failure_rate']);
  });

  it('网络 / 超时结果未知：保留去重窗口，下一轮不重复发送', async () => {
    const fetch = recordingFetch(() => Promise.reject(new Error('timeout')));
    const engine = createAlertEngine({
      config: config(),
      db: makeDb({ getAlertTaskStats: vi.fn(async () => ({ failed: 3, done: 7 })) }),
      failures: new SandboxFailureTracker(),
      dedupe: new AlertDedupe(new MemoryDedupeStore()),
      logger: makeLogger(),
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    expect((await engine.runOnce()).errors).toBe(1);
    const second = await engine.runOnce();
    expect(second.sent).toEqual([]);
    expect(second.suppressed).toBe(1);
    expect(fetch.calls).toHaveLength(1);
  });

  it('数据源互相隔离：失败率查询 / OOM 查询报错时，排队与建沙箱告警照常发送', async () => {
    const fetch = recordingFetch(() => new Response('', { status: 200 }));
    const tracker = new SandboxFailureTracker();
    tracker.recordFailure(new Error('boom'), NOW - 30_000);
    tracker.recordFailure(new Error('boom'), NOW - 20_000);
    tracker.recordFailure(new Error('boom'), NOW - 10_000);
    const engine = createAlertEngine({
      config: config(),
      db: makeDb({
        getAlertTaskStats: vi.fn(async () => Promise.reject(new Error('mysql down'))),
        getStaleQueuedTasks: vi.fn(async () => [{ type: 'video', count: 1, oldestMinutes: 21 }]),
      }),
      k8s: makeK8s({ oomIncidents: vi.fn(async () => Promise.reject(new Error('k8s 403'))) }),
      failures: tracker,
      dedupe: new AlertDedupe(new MemoryDedupeStore()),
      logger: makeLogger(),
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    const result = await engine.runOnce();
    expect(result.errors).toBe(2);
    expect(result.sent).toEqual(['queue_stuck', 'sandbox']);
  });

  it('备份数据源 403：跳过并提示检查 RBAC，同类错误 30 分钟内只打一次日志', async () => {
    const fetch = recordingFetch(() => new Response('', { status: 200 }));
    const logger = makeLogger();
    const forbidden = Object.assign(new Error('jobs.batch is forbidden'), { status: 403 });
    const engine = createAlertEngine({
      config: config(),
      db: makeDb(),
      k8s: makeK8s({ backupSnapshot: vi.fn(async () => Promise.reject(forbidden)) }),
      failures: new SandboxFailureTracker(),
      dedupe: new AlertDedupe(new MemoryDedupeStore()),
      logger,
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    const first = await engine.runOnce();
    expect(first.errors).toBe(1);
    expect(fetch.calls).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0]?.[0])).toContain('05-worker-alerts-rbac');

    const second = await engine.runOnce();
    expect(second.errors).toBe(1);
    expect(logger.warn).toHaveBeenCalledTimes(1); // 30 分钟内不刷屏
  });

  it('Redis 去重不可用时 fail-closed：不发送', async () => {
    const fetch = recordingFetch(() => new Response('', { status: 200 }));
    const store = new MemoryDedupeStore();
    store.fail = true;
    const logger = makeLogger();
    const engine = createAlertEngine({
      config: config(),
      db: makeDb({ getAlertTaskStats: vi.fn(async () => ({ failed: 3, done: 7 })) }),
      failures: new SandboxFailureTracker(),
      dedupe: new AlertDedupe(store),
      logger,
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    const result = await engine.runOnce();
    expect(result.sent).toEqual([]);
    expect(result.errors).toBe(1);
    expect(fetch.calls).toHaveLength(0);
    expect(String(logger.warn.mock.calls[0]?.[0])).toContain('去重失败');
  });

  it('备份规则：最近一次 Job 失败会发送', async () => {
    const fetch = recordingFetch(() => new Response('', { status: 200 }));
    const engine = createAlertEngine({
      config: config(),
      db: makeDb(),
      k8s: makeK8s({
        backupSnapshot: vi.fn(async () => ({
          cronJob: { name: 'mysql-backup', createdAt: isoAgo(30 * 24 * 3_600_000), lastSuccessfulTime: isoAgo(3_600_000) },
          jobs: [
            {
              name: 'mysql-backup-2',
              createdAt: isoAgo(1_800_000),
              failed: true,
              complete: false,
              completionTime: null,
              message: 'dump 失败',
            },
          ],
        })),
      }),
      failures: new SandboxFailureTracker(),
      dedupe: new AlertDedupe(new MemoryDedupeStore()),
      logger: makeLogger(),
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    const result = await engine.runOnce();
    expect(result.sent).toEqual(['backup']);
    expect(fetch.textAt()).toContain('mysql-backup-2');
  });

  it('磁盘规则已接线：数据源给出 90% 时发送（当前生产源固定 null）', async () => {
    const fetch = recordingFetch(() => new Response('', { status: 200 }));
    const engine = createAlertEngine({
      config: config(),
      db: makeDb(),
      k8s: makeK8s({ pvcUsage: vi.fn(async () => [{ volume: 'mysql', usedPercent: 0.9 }]) }),
      failures: new SandboxFailureTracker(),
      dedupe: new AlertDedupe(new MemoryDedupeStore()),
      logger: makeLogger(),
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    const result = await engine.runOnce();
    expect(result.sent).toEqual(['disk']);
    expect(fetch.textAt()).toContain('90.0%');
  });

  it('没有告警时不发请求、不打 info 日志', async () => {
    const fetch = recordingFetch(() => new Response('', { status: 200 }));
    const logger = makeLogger();
    const engine = createAlertEngine({
      config: config(),
      db: makeDb(),
      failures: new SandboxFailureTracker(),
      dedupe: new AlertDedupe(new MemoryDedupeStore()),
      logger,
      fetchImpl: fetch.impl,
      now: () => NOW,
    });
    await engine.runOnce();
    expect(fetch.calls).toHaveLength(0);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('日志脱敏：webhook URL 里的 token 不出现在任何日志里', async () => {
    const fetch = recordingFetch(() => new Response('', { status: 500 }));
    const logger = makeLogger();
    const engine = createAlertEngine({
      config: config({ webhookUrl: 'http://127.0.0.1/hook?token=SECRET_TOKEN' }),
      db: makeDb({ getAlertTaskStats: vi.fn(async () => ({ failed: 3, done: 7 })) }),
      failures: new SandboxFailureTracker(),
      dedupe: new AlertDedupe(new MemoryDedupeStore()),
      logger,
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    await engine.runOnce();
    const logs = [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls]
      .map((call) => String(call[0]))
      .join('\n');
    expect(logs).not.toContain('SECRET_TOKEN');
    expect(logs).not.toContain('127.0.0.1');
  });

  it('超长消息按 2000 UTF-8 字节截断，首行摘要保留', async () => {
    const fetch = recordingFetch(() => new Response('', { status: 200 }));
    const longType = 'x'.repeat(800);
    const engine = createAlertEngine({
      config: config(),
      db: makeDb({
        getStaleQueuedTasks: vi.fn(async () => [
          { type: longType, count: 1, oldestMinutes: 21 },
          { type: longType + 'y', count: 1, oldestMinutes: 22 },
          { type: longType + 'z', count: 1, oldestMinutes: 23 },
          { type: longType + 'w', count: 1, oldestMinutes: 24 },
        ]),
      }),
      failures: new SandboxFailureTracker(),
      dedupe: new AlertDedupe(new MemoryDedupeStore()),
      logger: makeLogger(),
      fetchImpl: fetch.impl,
      now: () => NOW,
    });

    await engine.runOnce();
    const body = fetch.textAt();
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(2000);
    expect(body.startsWith('【fcloud 告警】4 个任务排队超过 20 分钟')).toBe(true);
    expect(body.endsWith('…')).toBe(true);
  });
});
