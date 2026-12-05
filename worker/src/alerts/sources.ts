// 告警的数据采集：
//   - tasks 统计来自 worker 的 MySQL 封装（只读聚合）；
//   - 沙箱 OOM / 备份 Job / CronJob 来自 k8s API（worker 已有自研客户端，不引新依赖）；
//   - PVC 使用率当前固定不可用（见 pvcUsage 注释）。
import type { K8sApi } from '../sandbox/k8s-api.js';
import { assertK8sName } from '../sandbox/k8s-api.js';
import { BACKUP_CRONJOB_NAME, BACKUP_JOB_PREFIX } from './constants.js';
import type {
  BackupCronJobInfo,
  BackupJobInfo,
  BackupSnapshot,
  DiskUsage,
  SandboxOomIncident,
  StaleQueueRow,
  TaskFailureStats,
} from './rules.js';

/** 告警需要的 DB 只读方法；生产由 createDb 实现，单测传假对象。 */
export interface AlertSchedulerDb {
  getAlertTaskStats(sinceMinutes: number): Promise<TaskFailureStats>;
  getStaleQueuedTasks(olderThanMinutes: number): Promise<StaleQueueRow[]>;
}

export interface AlertK8sSource {
  /** 回看窗口内 OOMKilled 的沙箱 Pod（Pod 状态 + OOMKilling 事件合并）。 */
  oomIncidents(sinceMs: number): Promise<SandboxOomIncident[]>;
  /** mysql-backup 的 Job 历史 + CronJob 状态。 */
  backupSnapshot(): Promise<BackupSnapshot>;
  /** 拿不到返回 null（当前实现固定 null，不发起任何 K8s 调用）。 */
  pvcUsage(): Promise<DiskUsage[] | null>;
}

interface K8sList<T> {
  items?: T[];
}

interface RawPod {
  metadata?: { name?: string; labels?: Record<string, string> };
  status?: {
    containerStatuses?: Array<{
      state?: { terminated?: RawTerminated };
      lastState?: { terminated?: RawTerminated };
    }>;
  };
}

interface RawTerminated {
  reason?: string;
  finishedAt?: string;
}

interface RawEvent {
  reason?: string;
  message?: string;
  involvedObject?: { kind?: string; name?: string };
  lastTimestamp?: string;
  eventTime?: string;
  metadata?: { creationTimestamp?: string };
}

interface RawJob {
  metadata?: { name?: string; creationTimestamp?: string };
  status?: {
    succeeded?: number;
    failed?: number;
    completionTime?: string;
    conditions?: Array<{ type?: string; status?: string; reason?: string; message?: string }>;
  };
}

interface RawCronJob {
  metadata?: { name?: string; creationTimestamp?: string };
  status?: { lastSuccessfulTime?: string; lastScheduleTime?: string };
}

/** Pod 状态里的 OOMKilled（只认时间戳在窗口内的，避免旧 Pod 每 30 分钟重复告警）。 */
export function parseOomPods(pods: RawPod[], sinceMs: number): SandboxOomIncident[] {
  const out: SandboxOomIncident[] = [];
  for (const pod of pods) {
    const name = pod.metadata?.name;
    if (!name) continue;
    let latest: string | null = null;
    for (const status of pod.status?.containerStatuses ?? []) {
      // state.terminated：Pod 已经结束；lastState.terminated：容器重启过（k8s 驱动 restartPolicy=Never，
      // 但事件 / 边界情况下仍可能出现）。
      for (const terminated of [status.state?.terminated, status.lastState?.terminated]) {
        if (!terminated || terminated.reason !== 'OOMKilled' || !terminated.finishedAt) continue;
        const ms = Date.parse(terminated.finishedAt);
        if (!Number.isFinite(ms) || ms < sinceMs) continue;
        if (latest === null || Date.parse(latest) < ms) latest = terminated.finishedAt;
      }
    }
    if (latest !== null) {
      out.push({
        pod: name,
        taskId: pod.metadata?.labels?.['fcloud.task'] ?? null,
        finishedAt: latest,
        source: 'pod',
      });
    }
  }
  return out;
}

/** 命名空间事件里的 OOMKilling；只认沙箱 Pod（sbx- 前缀），时间戳缺失的跳过而不是猜。 */
export function parseOomEvents(events: RawEvent[], sinceMs: number): SandboxOomIncident[] {
  const out: SandboxOomIncident[] = [];
  for (const event of events) {
    if (event.reason !== 'OOMKilling') continue;
    if (event.involvedObject?.kind !== 'Pod') continue;
    const pod = event.involvedObject.name ?? '';
    if (!pod.startsWith('sbx-')) continue;
    const at = event.lastTimestamp ?? event.eventTime ?? event.metadata?.creationTimestamp;
    if (!at) continue;
    const ms = Date.parse(at);
    if (!Number.isFinite(ms) || ms < sinceMs) continue;
    out.push({ pod, taskId: null, finishedAt: at, source: 'event' });
  }
  return out;
}

/** 同一个 Pod 的 Pod 状态与事件只算一条；优先保留带 taskId 的记录。 */
export function mergeOomIncidents(pod: SandboxOomIncident[], events: SandboxOomIncident[]): SandboxOomIncident[] {
  const merged = new Map<string, SandboxOomIncident>();
  for (const incident of [...pod, ...events]) {
    const prev = merged.get(incident.pod);
    if (!prev) {
      merged.set(incident.pod, incident);
      continue;
    }
    const prevMs = Date.parse(prev.finishedAt);
    const nextMs = Date.parse(incident.finishedAt);
    if (nextMs > prevMs) {
      merged.set(incident.pod, { ...incident, taskId: incident.taskId ?? prev.taskId });
    } else if (!prev.taskId && incident.taskId) {
      merged.set(incident.pod, { ...prev, taskId: incident.taskId });
    }
  }
  return [...merged.values()];
}

/**
 * 备份 Job：只认终态（Complete / Failed 条件）；
 * `status.failed > 0` 但还没有 Failed 条件时是「重试中」，不算失败。
 */
export function parseBackupJobs(jobs: RawJob[]): BackupJobInfo[] {
  const out: BackupJobInfo[] = [];
  for (const job of jobs) {
    const name = job.metadata?.name ?? '';
    if (!name.startsWith(BACKUP_JOB_PREFIX)) continue;
    const conditions = job.status?.conditions ?? [];
    const complete =
      conditions.some((c) => c.type === 'Complete' && c.status === 'True') || (job.status?.succeeded ?? 0) > 0;
    const failedCondition = conditions.find((c) => c.type === 'Failed' && c.status === 'True');
    const failed = !complete && failedCondition !== undefined;
    // 既没 Complete 也没 Failed：Job 还在跑，忽略（等下一轮）。
    if (!complete && !failed) continue;
    out.push({
      name,
      createdAt: job.metadata?.creationTimestamp ?? null,
      failed,
      complete,
      completionTime: job.status?.completionTime ?? null,
      message: failed ? (failedCondition?.message ?? failedCondition?.reason ?? null) : null,
    });
  }
  return out;
}

export function createAlertK8sSource(opts: {
  api: K8sApi;
  appNamespace: string;
  sandboxNamespace: string;
  /** 可选：补充数据（OOM 事件 / CronJob）读不到时提示一次；30 分钟内不重复。 */
  onWarning?: (message: string) => void;
}): AlertK8sSource {
  const appNs = assertK8sName('namespace', opts.appNamespace);
  const sandboxNs = assertK8sName('namespace', opts.sandboxNamespace);
  const warnedAt = new Map<string, number>();

  const warn = (key: string, message: string): void => {
    if (!opts.onWarning) return;
    const now = Date.now();
    const last = warnedAt.get(key);
    if (last !== undefined && now - last < 30 * 60_000) return;
    warnedAt.set(key, now);
    opts.onWarning(message);
  };

  return {
    async oomIncidents(sinceMs) {
      const selector = encodeURIComponent('fcloud.sandbox=1');
      const pods = await opts.api.request<K8sList<RawPod>>(
        'GET',
        opts.api.podPath(sandboxNs, undefined, `labelSelector=${selector}`),
      );
      const podIncidents = parseOomPods(pods.items ?? [], sinceMs);
      let eventIncidents: SandboxOomIncident[] = [];
      try {
        const events = await opts.api.request<K8sList<RawEvent>>(
          'GET',
          `/api/v1/namespaces/${sandboxNs}/events?fieldSelector=${encodeURIComponent('reason=OOMKilling')}`,
          undefined,
          15_000,
        );
        eventIncidents = parseOomEvents(events.items ?? [], sinceMs);
      } catch {
        // 事件只是补充；RBAC / API 抖动不应让 Pod 状态里的 OOM 也丢掉。
        warn('oom-events', '告警：沙箱 OOM 事件读取失败，仅使用 Pod 状态判断（检查 sandbox 命名空间 events 权限）。');
      }
      return mergeOomIncidents(podIncidents, eventIncidents);
    },

    async backupSnapshot() {
      const res = await opts.api.request<K8sList<RawJob>>('GET', `/apis/batch/v1/namespaces/${appNs}/jobs`);
      const jobs = parseBackupJobs(res.items ?? []);
      let cronJob: BackupCronJobInfo | null = null;
      try {
        const cj = await opts.api.request<RawCronJob>(
          'GET',
          `/apis/batch/v1/namespaces/${appNs}/cronjobs/${BACKUP_CRONJOB_NAME}`,
        );
        cronJob = {
          name: cj.metadata?.name ?? BACKUP_CRONJOB_NAME,
          createdAt: cj.metadata?.creationTimestamp ?? null,
          lastSuccessfulTime: cj.status?.lastSuccessfulTime ?? null,
        };
      } catch {
        // CronJob 读不到（未建 / RBAC 未应用）：仍用 Job 历史判失败与最近成功；
        // 此时无法判断「从未成功」，规则会自然跳过这一分支。
        warn(
          'backup-cronjob',
          '告警：mysql-backup CronJob 读取失败，无法判断「从未成功备份」（检查 k8s/05-worker-alerts-rbac.yaml 是否已应用）。',
        );
      }
      return { cronJob, jobs };
    },

    /**
     * PVC 使用率：K8s API 没有这个指标。
     *
     * 试过 / 排除的方案：
     *   - PVC / PV 对象只有 capacity，没有 used；
     *   - metrics.k8s.io 只有 Pod / Node 的 CPU / 内存，没有 volume；
     *   - 进 mysql / objstore 容器 `df` 需要给 worker 数据服务的 pods/exec（安全边界倒退），
     *     而且 local-path 的 PV 只是节点上的目录，df 读到的是节点文件系统而不是 PVC 配额。
     *
     * 按需求「拿不到就跳过」：这里固定返回 null，engine 不告警、不报错，也不发起任何 K8s 调用。
     * 将来接入真实的 volume metrics 时，只要替换这个实现即可（evaluateDisk 已实现并有单测）。
     */
    async pvcUsage() {
      return null;
    },
  };
}
