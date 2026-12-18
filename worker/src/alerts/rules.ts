// 告警规则（纯函数）：输入是采集好的快照，输出最多一条 AlertMessage。
// 时间窗口 / 阈值都在 constants.ts；这里不访问 DB / K8s / 网络，便于逐条单测。
import {
  BACKUP_STALE_HOURS,
  BACKUP_STALE_MS,
  DISK_USAGE_THRESHOLD,
  FAILURE_MIN_COUNT,
  FAILURE_MIN_PERCENT,
  FAILURE_WINDOW_MINUTES,
  OOM_LOOKBACK_MS,
  QUEUE_STUCK_MINUTES,
  SANDBOX_FAILURE_THRESHOLD,
  SANDBOX_FAILURE_WINDOW_MS,
} from './constants.js';
import type { BreakerStatus } from '../llm/breaker.js';
import type { AlertMessage } from './types.js';
import { formatHours, formatUtc, formatWaitMinutes, oneLine, taskTypeLabel } from './text.js';
import { HEAVY_HOLD_ALERT_MS } from './constants.js';

export interface TaskFailureStats {
  failed: number;
  done: number;
}

export interface StaleQueueRow {
  type: string;
  count: number;
  /** 该类型里最久的等待分钟数（按 updated_at）。 */
  oldestMinutes: number;
}

export interface SandboxOomIncident {
  pod: string;
  taskId: string | null;
  /** 容器终止时间（ISO）。 */
  finishedAt: string;
  source: 'pod' | 'event';
}

export interface SandboxFailureSnapshot {
  consecutive: number;
  lastError: string | null;
  /** 最近一次失败时间（ISO）；没有失败过则为 null。 */
  lastAt: string | null;
}

export interface BackupJobInfo {
  name: string;
  createdAt: string | null;
  /** Job 最终失败（没有 Complete 条件 / succeeded=0 且 failed>0）。 */
  failed: boolean;
  /** Job 最终成功（有 Complete 条件或 succeeded>0）。 */
  complete: boolean;
  completionTime: string | null;
  message: string | null;
}

export interface BackupCronJobInfo {
  name: string;
  createdAt: string | null;
  lastSuccessfulTime: string | null;
}

export interface BackupSnapshot {
  cronJob: BackupCronJobInfo | null;
  jobs: BackupJobInfo[];
}

export interface DiskUsage {
  volume: string;
  /** 0~1，例如 0.86 = 86%。 */
  usedPercent: number;
}

const asCount = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0);

/** 规则 a：最近 30 分钟 failed ≥ 3 且占比 ≥ 30%（分母 = done + failed，排除 canceled）。 */
export function evaluateFailureRate(stats: TaskFailureStats): AlertMessage | null {
  const failed = asCount(stats.failed);
  const done = asCount(stats.done);
  const total = failed + done;
  // 用整数比较避免 30% 的浮点误差：3/10 命中，3/11 不命中。
  if (failed < FAILURE_MIN_COUNT || failed * 100 < total * FAILURE_MIN_PERCENT || total === 0) return null;
  const percent = ((failed / total) * 100).toFixed(1);
  return {
    kind: 'failure_rate',
    text:
      `【fcloud 告警】最近 ${FAILURE_WINDOW_MINUTES} 分钟任务失败率偏高：` +
      `失败 ${failed} / 完成 ${total}（${percent}%），阈值：失败 ≥${FAILURE_MIN_COUNT} 个且占比 ≥${FAILURE_MIN_PERCENT}%。`,
  };
}

/** 规则 b：有任务在 queued 状态停留超过 20 分钟；消息附任务类型。 */
export function evaluateQueueBacklog(rows: StaleQueueRow[]): AlertMessage | null {
  const stale = rows
    .map((row) => ({
      type: String(row.type ?? '').trim(),
      count: asCount(row.count),
      oldestMinutes: Number.isFinite(row.oldestMinutes) ? Math.max(0, row.oldestMinutes) : 0,
    }))
    .filter((row) => row.count > 0 && row.oldestMinutes > QUEUE_STUCK_MINUTES);
  if (stale.length === 0) return null;

  const total = stale.reduce((sum, row) => sum + row.count, 0);
  const oldest = Math.max(...stale.map((row) => row.oldestMinutes));
  const shown = [...stale].sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)).slice(0, 4);
  const parts = shown.map((row) => `${taskTypeLabel(row.type)} ${row.count} 个`);
  if (stale.length > shown.length) parts.push(`另有 ${stale.length - shown.length} 类`);
  return {
    kind: 'queue_stuck',
    text:
      `【fcloud 告警】${total} 个任务排队超过 ${QUEUE_STUCK_MINUTES} 分钟：` +
      `${parts.join('、')}（最久 ${formatWaitMinutes(oldest)}）。`,
  };
}

/**
 * 规则 c：沙箱 OOMKilled 或建沙箱连续失败。
 *
 * 两个子条件合成**同一类**告警：同一 tick 同时命中时只发一条（否则会突破「同一类 30 分钟一次」）。
 */
export function evaluateSandbox(
  input: { oom: SandboxOomIncident[]; failures: SandboxFailureSnapshot },
  now: number = Date.now(),
): AlertMessage | null {
  const since = now - OOM_LOOKBACK_MS;
  const oomByPod = new Map<string, SandboxOomIncident>();
  for (const incident of input.oom) {
    const finished = Date.parse(incident.finishedAt);
    if (!Number.isFinite(finished) || finished < since) continue;
    const prev = oomByPod.get(incident.pod);
    if (!prev || Date.parse(prev.finishedAt) < finished) oomByPod.set(incident.pod, incident);
  }
  const oom = [...oomByPod.values()].sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt));

  const failures = input.failures;
  const lastAt = failures.lastAt ? Date.parse(failures.lastAt) : Number.NaN;
  const createFailures =
    failures.consecutive >= SANDBOX_FAILURE_THRESHOLD &&
    Number.isFinite(lastAt) &&
    now - lastAt <= SANDBOX_FAILURE_WINDOW_MS;

  if (oom.length === 0 && !createFailures) return null;

  const details: string[] = [];
  if (oom.length > 0) {
    const names = oom.slice(0, 3).map((item) => item.pod);
    const more = oom.length > names.length ? ` 等 ${oom.length} 个` : '';
    const task = oom[0]?.taskId ? `，任务 ${oom[0].taskId}` : '';
    details.push(`${oom.length} 个沙箱 Pod 因 OOMKilled 退出（${names.join('、')}${more}${task}，最近 ${formatUtc(oom[0]?.finishedAt)}）`);
  }
  if (createFailures) {
    const reason = oneLine(failures.lastError ?? '未知原因').slice(0, 160);
    details.push(`建沙箱连续失败 ${failures.consecutive} 次（最近一次：${reason}）`);
  }
  return { kind: 'sandbox', text: `【fcloud 告警】沙箱异常：${details.join('；')}。` };
}

/**
 * 规则 d：mysql-backup 最近一次终态 Job 失败，或超过 26 小时没有成功。
 *
 * 判定顺序（避免同一 tick 发两条）：
 *   1. 只看终态 Job（Running 不算失败），按 creationTimestamp 取最近一次；
 *   2. 最近一次终态失败 → 一条告警；若同时满足 26h 无成功，合并进同一条；
 *   3. 否则只判 26h 无成功；从未成功时以 CronJob 创建时间为基线（新装不立刻告警）。
 */
export function evaluateBackup(snapshot: BackupSnapshot | null, now: number = Date.now()): AlertMessage | null {
  if (!snapshot) return null;
  const jobs = snapshot.jobs.filter((job) => job.failed || job.complete);
  const latest = [...jobs].sort((a, b) => {
    const at = Date.parse(a.createdAt ?? '');
    const bt = Date.parse(b.createdAt ?? '');
    return (Number.isFinite(bt) ? bt : 0) - (Number.isFinite(at) ? at : 0);
  })[0];

  let lastSuccess = Number.NaN;
  const cronSuccess = Date.parse(snapshot.cronJob?.lastSuccessfulTime ?? '');
  if (Number.isFinite(cronSuccess)) lastSuccess = cronSuccess;
  for (const job of jobs) {
    if (!job.complete) continue;
    const at = Date.parse(job.completionTime ?? '');
    if (Number.isFinite(at)) lastSuccess = Number.isFinite(lastSuccess) ? Math.max(lastSuccess, at) : at;
  }

  const latestFailed = latest?.failed === true;
  const stale = Number.isFinite(lastSuccess)
    ? now - lastSuccess > BACKUP_STALE_MS
    : (() => {
        const created = Date.parse(snapshot.cronJob?.createdAt ?? '');
        return Number.isFinite(created) && now - created > BACKUP_STALE_MS;
      })();

  if (!latestFailed && !stale) return null;

  if (latestFailed) {
    const reason = latest?.message ? `（${oneLine(latest.message).slice(0, 120)}）` : '';
    const failedText = `最近一次备份 Job ${latest?.name ?? '未知'} 失败${reason}`;
    if (!stale) return { kind: 'backup', text: `【fcloud 告警】MySQL 备份异常：${failedText}。` };
    const staleText = Number.isFinite(lastSuccess)
      ? `已 ${formatHours(now - lastSuccess)} 没有成功备份`
      : '从未成功备份';
    return {
      kind: 'backup',
      text: `【fcloud 告警】MySQL 备份异常：${failedText}；${staleText}（阈值 ${BACKUP_STALE_HOURS} 小时）。`,
    };
  }

  if (Number.isFinite(lastSuccess)) {
    return {
      kind: 'backup',
      text:
        `【fcloud 告警】MySQL 备份已 ${formatHours(now - lastSuccess)} 没有成功` +
        `（阈值 ${BACKUP_STALE_HOURS} 小时，最近成功 ${formatUtc(new Date(lastSuccess))}）。`,
    };
  }
  const created = Date.parse(snapshot.cronJob?.createdAt ?? '');
  return {
    kind: 'backup',
    text: `【fcloud 告警】MySQL 备份从未成功（CronJob 已创建 ${formatHours(now - created)}，阈值 ${BACKUP_STALE_HOURS} 小时）。`,
  };
}

/**
 * 规则 e：objstore / mysql 的 PVC 使用率 ≥ 85%。
 *
 * 纯函数保留完整判定（便于以后接入真实数据源）；当前数据源固定返回 null（拿不到就跳过），
 * 原因见 sources.ts 的 pvcUsage 注释与 PR 说明。
 */
export function evaluateDisk(usages: DiskUsage[] | null): AlertMessage | null {
  if (!usages || usages.length === 0) return null;
  const hits = usages
    .filter(
      (usage) =>
        Number.isFinite(usage.usedPercent) && usage.usedPercent >= 0 && usage.usedPercent >= DISK_USAGE_THRESHOLD,
    )
    .sort((a, b) => b.usedPercent - a.usedPercent);
  if (hits.length === 0) return null;
  const parts = hits.map((usage) => `${oneLine(usage.volume)} ${(usage.usedPercent * 100).toFixed(1)}%`);
  return {
    kind: 'disk',
    text: `【fcloud 告警】磁盘使用率过高：${parts.join('、')}（阈值 ${DISK_USAGE_THRESHOLD * 100}%）。`,
  };
}

/**
 * 规则 f（3.15.9）：模型熔断。额度耗尽 / key 失效时任务会暂停排队等恢复，必须让管理员马上知道去充值 / 换 key。
 * 同一类 30 分钟去重：熔断持续期间每 30 分钟提醒一次，恢复（熔断闭合）后自动停止。
 */
export function evaluateLlmBreaker(status: BreakerStatus | null): AlertMessage | null {
  if (!status) return null;
  const why = status.trip.reason === 'quota' ? '额度 / 余额不足' : 'API Key 无效或没有权限';
  const state = status.state === 'open'
    ? `熔断中（约 ${Math.max(1, Math.round(status.openForMs / 60_000))} 分钟后半开探测）`
    : '半开（放行一个探测任务）';
  return {
    kind: 'llm',
    text:
      `【fcloud 告警】模型服务不可用：${why}。新任务已暂停排队，${state}；` +
      `1 小时内第 ${status.trips} 次熔断。充值 / 换 key 后无需操作，探测成功会自动恢复。`,
  };
}

/** 一条持有过久的重活租约（2026-12 漏洞 3 的告警输入）。 */
export interface HeavyHoldRow {
  /** 租约 id（holderId）。 */
  id: string;
  /** 重活种类（verify_browser / render_video …）。 */
  kind: string;
  /** 已持有时长（毫秒）。 */
  heldMs: number;
  /** 属于哪个任务（能关联到就带上）。 */
  taskId?: string | null;
}

/**
 * 规则 g（2026-12 漏洞 3）：重活令牌被连续续约超过 HEAVY_HOLD_ALERT_MS。
 *
 * 为什么需要：续约成功说明持有者还活着，但一个重活正常最长的就是视频渲染 10 分钟上限，
 * 15 分钟还在续说明这一步卡住了（死循环 / 卡 IO）。它占着名额，其他人都在排队。
 * 告警要带 taskId / kind / 已占时长，运营才能直接去查那个任务。
 */
export function evaluateHeavyHold(
  holds: HeavyHoldRow[] | null,
  thresholdMs: number = HEAVY_HOLD_ALERT_MS,
): AlertMessage | null {
  if (!holds || holds.length === 0) return null;
  const hits = holds
    .filter((h) => Number.isFinite(h.heldMs) && h.heldMs >= thresholdMs)
    .sort((a, b) => b.heldMs - a.heldMs)
    .slice(0, 5);
  if (hits.length === 0) return null;
  const minutes = Math.max(1, Math.round(thresholdMs / 60_000));
  const parts = hits.map((h) => {
    const heldMin = Math.max(1, Math.round(h.heldMs / 60_000));
    const task = h.taskId ? ` task=${oneLine(h.taskId)}` : '';
    return `${oneLine(h.kind)}${task}（已占 ${heldMin} 分钟）`;
  });
  const more = holds.length > hits.length ? `（共 ${holds.length} 个）` : '';
  return {
    kind: 'heavy',
    text:
      `【fcloud 告警】重活令牌被长时间占用：${parts.join('、')}${more}。` +
      `阈值 ${minutes} 分钟：这些重活可能卡住了，它们占着内存名额，其他任务在排队。`,
  };
}
