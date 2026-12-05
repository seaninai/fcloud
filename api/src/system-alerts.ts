import type { SystemSnapshot } from './system.js';

export interface SystemAlert {
  severity: 'critical' | 'warning' | 'info';
  message: string;
}

type SystemAlertSources = Pick<SystemSnapshot, 'node' | 'pods' | 'sandbox' | 'queues' | 'storage'>;

const WORK_QUEUES = ['fcloud.tasks', 'fcloud.render'] as const;
const ONE_HOUR_MS = 60 * 60 * 1000;

/** 根据同一份系统快照和采集时刻判定告警，不访问外部服务。 */
export function buildSystemAlerts(sources: SystemAlertSources, now: number): SystemAlert[] {
  const { node, pods, sandbox, queues, storage } = sources;
  const alerts: SystemAlert[] = [];
  const workQueues = WORK_QUEUES.map((name) => queues?.find((queue) => queue.name === name));

  for (const queue of workQueues) {
    if (queue?.consumers === 0) {
      alerts.push({ severity: 'critical', message: `${queue.name} 没有 worker 在接任务，新任务会一直排队` });
    }
  }

  for (const pod of pods ?? []) {
    if (pod.restarts <= 0 || !pod.lastRestartAt) continue;
    const age = now - Date.parse(pod.lastRestartAt);
    if (age >= 0 && age < ONE_HOUR_MS) {
      alerts.push({ severity: 'warning', message: `Pod ${pod.name} 在最近 1 小时内重启过，累计重启 ${pod.restarts} 次` });
    }
  }

  const pending = workQueues.reduce((total, queue) => total + (queue?.messages ?? 0), 0);
  const partialBacklog = workQueues.some((queue) => queue?.messages == null);
  if (sandbox?.capacityFull === true && pending > 0) {
    const count = partialBacklog ? `至少 ${pending}` : String(pending);
    alerts.push({ severity: 'info', message: `沙箱已满，${count} 个任务在排队` });
  }

  const unavailable: string[] = [];
  if (node === null) unavailable.push('节点');
  if (pods === null) unavailable.push('Pod');
  if (sandbox?.capacityFull == null) unavailable.push('沙箱配额');
  if (queues === null || partialBacklog || queues.some((queue) => queue.consumers === null || queue.messages === null)) {
    unavailable.push('队列');
  }
  if (storage?.mysqlBytes == null || storage.artifactBytes == null) unavailable.push('存储');
  if (unavailable.length > 0) {
    alerts.push({ severity: 'info', message: `暂时无法获取部分系统数据（${unavailable.join('、')}）` });
  }

  return alerts;
}
