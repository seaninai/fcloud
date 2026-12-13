// 管理后台「系统」页的接口与纯逻辑（issue #37）。
//
// 后端：GET /api/admin/system（api/src/admin-system.ts）。
// 所有字段都可能为 null —— 表示那一路取不到（k8s 不可用 / metrics-server 没装 /
// AMQP 连不上），前端要显示「—」而不是 0，更不能整页报错。
import { request } from './api.js';
import { translate, type Lang } from './i18n.js';

export interface SystemNode {
  name: string;
  cpuCores: number | null;
  cpuMillicores: number | null;
  memoryTotalBytes: number | null;
  memoryUsedBytes: number | null;
  podCount: number | null;
}

export interface SystemPod {
  name: string;
  phase: string;
  ready: boolean;
  restarts: number;
  cpuMillicores: number | null;
  memoryBytes: number | null;
}

export interface SystemSandbox {
  running: number | null;
  used?: number | null;
  quota: number | null;
}

export interface SystemQueue {
  name: string;
  messages: number | null;
  consumers: number | null;
}

export interface SystemStorage {
  mysqlBytes: number | null;
  artifactBytes: number | null;
}

export interface SystemAlert {
  severity: 'critical' | 'warning' | 'info';
  message: string;
}

export interface SystemSnapshot {
  node: SystemNode | null;
  pods: SystemPod[] | null;
  sandbox: SystemSandbox | null;
  queues: SystemQueue[] | null;
  storage: SystemStorage | null;
  alerts?: SystemAlert[];
  fetchedAt: string;
}

export const systemApi = {
  snapshot: () => request<SystemSnapshot>('/api/admin/system'),
};

/** 自动刷新间隔（issue 要求 15 秒）。 */
export const SYSTEM_REFRESH_MS = 15_000;

// ---------- 展示辅助（纯函数，便于单测） ----------

/** 百分比：拿不到分子或分母就返回 null（显示「—」而不是 0%）。 */
export function usagePercent(used: number | null | undefined, total: number | null | undefined): number | null {
  if (used === null || used === undefined || total === null || total === undefined) return null;
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null;
  const pct = (used / total) * 100;
  if (!Number.isFinite(pct)) return null;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

/** CPU 核数（1.5 核保留一位小数，整数不带小数）。 */
export function formatCores(cores: number | null): string {
  if (cores === null || !Number.isFinite(cores)) return '—';
  return Number.isInteger(cores) ? String(cores) : cores.toFixed(1);
}

/** CPU 核数（**不带单位**）：`1250` → `1.25`，`250` → `250m`。用于「a / b 核」这种组合文案。 */
export function formatCoreNumber(milli: number | null): string {
  if (milli === null || !Number.isFinite(milli) || milli < 0) return '—';
  if (milli < 1000) return `${Math.round(milli)}m`;
  const cores = milli / 1000;
  return Number.isInteger(cores) ? String(cores) : cores.toFixed(2);
}

/** millicores → 人类可读（`1250` → `1.25 核`，小值显示毫核）。 */
export function formatMillicores(milli: number | null, lang: Lang = 'zh'): string {
  const value = formatCoreNumber(milli);
  if (value === '—' || value.endsWith('m')) return value;
  return translate(lang, 'admin.system.cores', { n: value });
}

/** 字节 → 人类可读（1024 进制，与后端 SUM(size) 的口径一致）。 */
export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[index]}`;
}

/** Pod 状态 → 胶囊色调（与 #34 的统一 token 一致）。 */
export type PodTone = 'pill-jade' | 'pill-gold' | 'pill-danger' | 'pill-muted';

export function podTone(pod: SystemPod): PodTone {
  if (pod.phase === 'Failed') return 'pill-danger';
  if (pod.phase === 'Running') return pod.ready ? 'pill-jade' : 'pill-gold';
  if (pod.phase === 'Pending') return 'pill-gold';
  return 'pill-muted';
}

/** Pod 状态的中文短标签（英文界面走 admin.pod.* 键）。 */
export function podStatusText(pod: SystemPod, lang: Lang = 'zh'): string {
  if (pod.phase === 'Running') return translate(lang, pod.ready ? 'admin.pod.running' : 'admin.pod.notReady');
  if (pod.phase === 'Pending') return translate(lang, 'admin.pod.pending');
  if (pod.phase === 'Succeeded') return translate(lang, 'admin.pod.succeeded');
  if (pod.phase === 'Failed') return translate(lang, 'admin.pod.failed');
  return pod.phase || translate(lang, 'admin.pod.unknown');
}

/** 队列有积压时高亮（issue：>0 时高亮）。 */
export function queueHasBacklog(queue: SystemQueue): boolean {
  return queue.messages !== null && queue.messages > 0;
}

/** 沙箱展示文案：`已用配额 / 上限`，旧版快照使用运行数。 */
export function formatSandbox(sandbox: SystemSandbox | null): string {
  if (!sandbox) return '—';
  const used = sandbox.used === undefined ? sandbox.running : sandbox.used;
  return `${used ?? '—'} / ${sandbox.quota ?? '—'}`;
}
