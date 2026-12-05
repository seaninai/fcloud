import { describe, expect, it } from 'vitest';
import type { K8sApi } from '../sandbox/k8s-api.js';
import {
  createAlertK8sSource,
  mergeOomIncidents,
  parseBackupJobs,
  parseOomEvents,
  parseOomPods,
  type AlertK8sSource,
} from './sources.js';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const isoAgo = (ms: number): string => new Date(NOW - ms).toISOString();

function makeApi(handler: (path: string) => unknown = () => ({})): {
  api: K8sApi;
  calls: string[];
} {
  const calls: string[] = [];
  const fake = {
    podPath(namespace: string, pod?: string, query?: string): string {
      const base = `/api/v1/namespaces/${namespace}/pods`;
      const p = pod === undefined ? base : `${base}/${pod}`;
      return query ? `${p}?${query}` : p;
    },
    async request<T>(_method: string, path: string): Promise<T> {
      calls.push(path);
      return handler(path) as T;
    },
  };
  return { api: fake as unknown as K8sApi, calls };
}

describe('OOM 解析', () => {
  it('state.terminated.reason=OOMKilled 且时间在窗口内才算', () => {
    const incidents = parseOomPods(
      [
        {
          metadata: { name: 'sbx-a', labels: { 'fcloud.task': 'task-a' } },
          status: {
            containerStatuses: [{ state: { terminated: { reason: 'OOMKilled', finishedAt: isoAgo(60_000) } } }],
          },
        },
        {
          metadata: { name: 'sbx-old' },
          status: {
            containerStatuses: [
              { state: { terminated: { reason: 'OOMKilled', finishedAt: isoAgo(20 * 60_000) } } },
            ],
          },
        },
        {
          metadata: { name: 'sbx-error' },
          status: {
            containerStatuses: [{ state: { terminated: { reason: 'Error', finishedAt: isoAgo(60_000) } } }],
          },
        },
      ],
      NOW - 15 * 60_000,
    );
    expect(incidents).toEqual([
      { pod: 'sbx-a', taskId: 'task-a', finishedAt: isoAgo(60_000), source: 'pod' },
    ]);
  });

  it('lastState.terminated 也能识别', () => {
    const incidents = parseOomPods(
      [
        {
          metadata: { name: 'sbx-b' },
          status: {
            containerStatuses: [
              { lastState: { terminated: { reason: 'OOMKilled', finishedAt: isoAgo(120_000) } } },
            ],
          },
        },
      ],
      NOW - 15 * 60_000,
    );
    expect(incidents[0]?.pod).toBe('sbx-b');
  });

  it('OOMKilling 事件只认 sbx- Pod，时间戳缺失跳过', () => {
    const incidents = parseOomEvents(
      [
        {
          reason: 'OOMKilling',
          involvedObject: { kind: 'Pod', name: 'sbx-event' },
          lastTimestamp: isoAgo(30_000),
        },
        {
          reason: 'OOMKilling',
          involvedObject: { kind: 'Pod', name: 'mysql-0' },
          lastTimestamp: isoAgo(30_000),
        },
        { reason: 'OOMKilling', involvedObject: { kind: 'Pod', name: 'sbx-no-time' } },
        {
          reason: 'OOMKilling',
          involvedObject: { kind: 'Pod', name: 'sbx-old' },
          lastTimestamp: isoAgo(20 * 60_000),
        },
      ],
      NOW - 15 * 60_000,
    );
    expect(incidents.map((item) => item.pod)).toEqual(['sbx-event']);
  });

  it('同一 Pod 的 Pod 状态与事件合并成一条，保留 taskId', () => {
    const merged = mergeOomIncidents(
      [{ pod: 'sbx-same', taskId: 'task-1', finishedAt: isoAgo(60_000), source: 'pod' }],
      [{ pod: 'sbx-same', taskId: null, finishedAt: isoAgo(30_000), source: 'event' }],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ pod: 'sbx-same', taskId: 'task-1', source: 'event' });
    expect(merged[0]?.finishedAt).toBe(isoAgo(30_000));
  });
});

describe('备份 Job 解析', () => {
  it('只认 mysql-backup 终态 Job：Complete / Failed；重试中不算失败', () => {
    const jobs = parseBackupJobs([
      {
        metadata: { name: 'mysql-backup-1', creationTimestamp: isoAgo(3_600_000) },
        status: { succeeded: 1, completionTime: isoAgo(3_000_000), conditions: [{ type: 'Complete', status: 'True' }] },
      },
      {
        metadata: { name: 'mysql-backup-2', creationTimestamp: isoAgo(2_400_000) },
        status: {
          failed: 2,
          conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit' }],
        },
      },
      {
        // 失败过一次但仍在重试：没有终态条件，不能当失败
        metadata: { name: 'mysql-backup-3', creationTimestamp: isoAgo(1_800_000) },
        status: { failed: 1 },
      },
      {
        metadata: { name: 'other-job', creationTimestamp: isoAgo(1_000) },
        status: { failed: 1, conditions: [{ type: 'Failed', status: 'True' }] },
      },
    ]);
    expect(jobs.map((job) => job.name)).toEqual(['mysql-backup-1', 'mysql-backup-2']);
    expect(jobs[0]).toMatchObject({ complete: true, failed: false });
    expect(jobs[1]).toMatchObject({ complete: false, failed: true });
    expect(jobs[1]?.message).toContain('backoff limit');
  });
});

describe('K8s 数据源', () => {
  const source = (
    handler: (path: string) => unknown,
    onWarning?: (message: string) => void,
  ): { k8s: AlertK8sSource; calls: string[] } => {
    const { api, calls } = makeApi(handler);
    return {
      k8s: createAlertK8sSource({
        api,
        appNamespace: 'fcloud',
        sandboxNamespace: 'fcloud-sandbox',
        ...(onWarning ? { onWarning } : {}),
      }),
      calls,
    };
  };

  it('OOM：查沙箱 Pod（labelSelector）+ OOMKilling 事件，并合并', async () => {
    const { k8s, calls } = source((path) => {
      if (path.includes('/pods')) {
        return {
          items: [
            {
              metadata: { name: 'sbx-a', labels: { 'fcloud.task': 'task-a' } },
              status: {
                containerStatuses: [{ state: { terminated: { reason: 'OOMKilled', finishedAt: isoAgo(60_000) } } }],
              },
            },
          ],
        };
      }
      return {
        items: [
          { reason: 'OOMKilling', involvedObject: { kind: 'Pod', name: 'sbx-a' }, lastTimestamp: isoAgo(30_000) },
        ],
      };
    });
    const incidents = await k8s.oomIncidents(NOW - 15 * 60_000);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ pod: 'sbx-a', taskId: 'task-a' });
    expect(calls[0]).toContain('/api/v1/namespaces/fcloud-sandbox/pods');
    expect(calls[0]).toContain('labelSelector=fcloud.sandbox%3D1');
    expect(calls[1]).toContain('fieldSelector=reason%3DOOMKilling');
  });

  it('事件查询失败不影响 Pod 状态里的 OOM，并提示一次（30 分钟节流）', async () => {
    const warnings: string[] = [];
    const { k8s } = source((path) => {
      if (path.includes('/pods')) {
        return {
          items: [
            {
              metadata: { name: 'sbx-a' },
              status: {
                containerStatuses: [{ state: { terminated: { reason: 'OOMKilled', finishedAt: isoAgo(60_000) } } }],
              },
            },
          ],
        };
      }
      throw new Error('events 403');
    }, (message) => warnings.push(message));
    const incidents = await k8s.oomIncidents(NOW - 15 * 60_000);
    expect(incidents.map((item) => item.pod)).toEqual(['sbx-a']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('OOM 事件读取失败');

    // 第二次同错误不再重复提示
    await k8s.oomIncidents(NOW - 15 * 60_000);
    expect(warnings).toHaveLength(1);
  });

  it('备份：读 fcloud 的 Jobs + mysql-backup CronJob', async () => {
    const { k8s, calls } = source((path) => {
      if (path.includes('/cronjobs/')) {
        return {
          metadata: { name: 'mysql-backup', creationTimestamp: isoAgo(30 * 24 * 3_600_000) },
          status: { lastSuccessfulTime: isoAgo(3_600_000) },
        };
      }
      return {
        items: [
          {
            metadata: { name: 'mysql-backup-1', creationTimestamp: isoAgo(3_600_000) },
            status: { succeeded: 1, completionTime: isoAgo(3_000_000), conditions: [{ type: 'Complete', status: 'True' }] },
          },
        ],
      };
    });
    const snapshot = await k8s.backupSnapshot();
    expect(snapshot.cronJob?.lastSuccessfulTime).toBe(isoAgo(3_600_000));
    expect(snapshot.jobs.map((job) => job.name)).toEqual(['mysql-backup-1']);
    expect(calls[0]).toBe('/apis/batch/v1/namespaces/fcloud/jobs');
    expect(calls[1]).toBe('/apis/batch/v1/namespaces/fcloud/cronjobs/mysql-backup');
  });

  it('CronJob 读不到（404 / RBAC）时仍保留 Job 列表，并提示检查 RBAC', async () => {
    const warnings: string[] = [];
    const { k8s } = source((path) => {
      if (path.includes('/cronjobs/')) throw new Error('404');
      return {
        items: [
          {
            metadata: { name: 'mysql-backup-1', creationTimestamp: isoAgo(3_600_000) },
            status: { conditions: [{ type: 'Failed', status: 'True', message: 'boom' }] },
          },
        ],
      };
    }, (message) => warnings.push(message));
    const snapshot = await k8s.backupSnapshot();
    expect(snapshot.cronJob).toBeNull();
    expect(snapshot.jobs[0]).toMatchObject({ name: 'mysql-backup-1', failed: true });
    expect(warnings[0]).toContain('CronJob 读取失败');
  });

  it('PVC 使用率固定不可用：返回 null 且不发起任何 K8s 调用', async () => {
    const { k8s, calls } = source(() => {
      throw new Error('不应发起请求');
    });
    await expect(k8s.pvcUsage()).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });
});
