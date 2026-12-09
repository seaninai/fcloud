// 管理后台接口（CONTRACTS §7「管理员」）。
// 后端实现在 api/src/admin-tasks.ts 与 api/src/invites.ts；这里只做前端封装，
// 类型与后端返回形状一一对应（字段名以实际响应为准，不从 DESIGN 猜）。
import { LIMITS } from '@fcloud/shared';
import type { Invite, Task, TaskStatus, User } from '@fcloud/shared';
import { request } from './api.js';

/** 单个用户的当日任务用量（issue #77）。**只有邮箱与数字**，不含任何对话内容。 */
export interface UserUsage {
  email: string;
  tokens: number;
}

/** GET /api/admin/stats 的响应。字段名与 api/src/admin-tasks.ts 的 stats handler 一致。 */
export interface AdminStatsResponse {
  userCount: number;
  todayTaskCount: number;
  /** 每种状态的任务数；后端保证六个状态都有键（初始化为 0）。 */
  tasksByStatus: Record<TaskStatus, number>;
  todayTokens: number;
  /** artifacts 表 size 求和，字节。 */
  artifactBytes: number;
  /** issue #77：当日任务用量前 20 名（邮箱 + token 数）。 */
  topUserUsageByTask: UserUsage[];
}

export interface AdminUsersResponse {
  users: AdminUser[];
}

/**
 * 按用户的限制覆盖（users 表三列）。**null = 没设置，用全站默认**：
 * maxRunning 默认 LIMITS.maxRunningPerUser、submitsPerMinute 默认 LIMITS.submitsPerMinute、
 * dailyTokenBudget 默认按部署配置（前端不猜具体数字）。
 */
export interface UserLimits {
  maxRunning: number | null;
  submitsPerMinute: number | null;
  dailyTokenBudget: number | null;
}

/** GET /api/admin/users 的一行：公开字段 + 三项限制的原始值。 */
export interface AdminUser extends User {
  /** 旧 api 没有这个字段；新 api 一定返回（三项都是 null 表示全用默认）。 */
  limits?: UserLimits;
}

/** 三项都是 NULL（= 全用全站默认）。 */
export const EMPTY_USER_LIMITS: UserLimits = {
  maxRunning: null,
  submitsPerMinute: null,
  dailyTokenBudget: null,
};

/** PATCH /api/admin/users/:id/limits 的请求体：只带要改的项，null = 恢复默认。 */
export interface UpdateUserLimitsInput {
  maxRunning?: number | null;
  submitsPerMinute?: number | null;
  dailyTokenBudget?: number | null;
}

export interface UpdateUserLimitsResponse {
  user: AdminUser;
}

/** 覆盖值的上限（与 api/src/user-limits.ts 的 MAX_OVERRIDE 一致）。 */
export const USER_LIMIT_MAX = 1_000_000_000;

export interface AdminInvitesResponse {
  invites: Invite[];
}

/** GET /api/admin/tasks 的响应（issue #38 起带 cursor 分页）。 */
export interface AdminTasksResponse {
  tasks: Task[];
  /**
   * 下一页的游标（= 本页最后一条的 id）；`null` = 到底了。
   *
   * 旧 api 没有这个字段（那时一次返回全部）：前端按 `undefined` 当「到底了」处理，
   * 所以老后端也能正常显示一页。
   */
  nextCursor?: string | null;
}

// ---------- 重活记录（issue #115） ----------

/** 与 api/src/admin-ops.ts 的 OP_KINDS 一致。 */
export const OP_KIND_LABELS = {
  verify_browser: '浏览器验收',
  verify_document: '文档验收',
  verify_video: '视频验收',
  render_video: '视频渲染',
  exec_heavy: '重命令',
} as const;
export type OpKind = keyof typeof OP_KIND_LABELS;

/** GET /api/admin/tasks/:id/ops 的一项。 */
export interface TaskOp {
  id: number;
  kind: OpKind;
  cpuMs: number | null;
  memPeakBytes: number | null;
  wallMs: number | null;
  ok: boolean;
  detail: string | null;
  createdAt: string;
  /** 拿令牌排队等待（毫秒）；null = 不适用（开关关闭 / 该 kind 不占令牌）。 */
  tokenWaitMs?: number | null;
  /** 等超时、没拿到令牌就照常执行。 */
  tokenDegraded?: boolean;
}

export interface AdminTaskOpsResponse {
  ops: TaskOp[];
}

export interface OpMetric {
  avg: number | null;
  p90: number | null;
}

export interface OpKindStats {
  kind: OpKind;
  /** 窗口内的次数（含该指标读不到的样本）。 */
  count: number;
  /** 各指标有值的样本数（NULL 不计入 avg / P90）。 */
  cpuSamples: number;
  memSamples: number;
  wallSamples: number;
  cpuMs: OpMetric;
  memPeakBytes: OpMetric;
  wallMs: OpMetric;
  /** 拿令牌排队时间：有值样本数（NULL = 开关关闭 / 该 kind 不占令牌，不计入）。 */
  tokenWaitSamples: number;
  /** 拿令牌排队时间：avg / P90（毫秒）。没有样本时两者都是 null。 */
  tokenWaitMs: OpMetric;
  /** 降级次数（等超时、没拿到令牌就照常执行的条数）。 */
  tokenDegraded: number;
}

export interface AdminOpsStatsResponse {
  days: number;
  kinds: OpKindStats[];
}

/** GET /api/admin/heavy-tokens 的响应（重活令牌面板）。 */
export interface HeavyTokenStatus {
  /** 开关是否打开（api 与 worker 读同一个 HEAVY_TOKEN_ENABLED；没设就是 false）。 */
  enabled: boolean;
  /** 总份额；未启用时 null。 */
  total: number | null;
  /** 当前已占用的份额（只算未过期租约）；未启用时 null。 */
  used: number | null;
  /** 当前排队等令牌的请求数（只算存活条目）；未启用时 null。 */
  queued: number | null;
  /** 读 Redis 失败时的提示（接口仍是 200，见 api/src/admin-heavy-tokens.ts）。 */
  error?: string;
}

/** POST /api/admin/invites 的入参：两个都可选，后端默认 maxUses=1、不过期。 */
export interface CreateInviteInput {
  maxUses?: number;
  expiresInDays?: number;
}

export interface CreateInviteResponse {
  invite: Invite;
}

/** 任务列表按状态筛选时用；空字符串 = 不筛选（= 后端不传 status）。 */
export const ADMIN_TASK_FILTERS = [
  { value: '', label: '全部' },
  { value: 'queued', label: '排队中' },
  { value: 'running', label: '进行中' },
  { value: 'verifying', label: '校验中' },
  { value: 'done', label: '已完成' },
  { value: 'failed', label: '失败' },
  { value: 'canceled', label: '已取消' },
] as const;

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  queued: '排队中',
  running: '进行中',
  verifying: '校验中',
  done: '已完成',
  failed: '失败',
  canceled: '已取消',
};

export const adminApi = {
  stats: () => request<AdminStatsResponse>('/api/admin/stats'),
  users: () => request<AdminUsersResponse>('/api/admin/users'),
  /** 改某个用户的三项限制；null = 恢复默认（清成 NULL）。只有管理员能调。 */
  updateUserLimits: (id: number, input: UpdateUserLimitsInput) =>
    request<UpdateUserLimitsResponse>(`/api/admin/users/${id}/limits`, { method: 'PATCH', body: input }),
  invites: () => request<AdminInvitesResponse>('/api/admin/invites'),
  createInvite: (input: CreateInviteInput) =>
    request<CreateInviteResponse>('/api/admin/invites', { method: 'POST', body: input }),
  /**
   * 任务列表（issue #38 起支持 cursor 分页）。
   *
   * `status` 为空字符串表示不筛选，此时不带 query（比传空串更贴合后端语义）。
   * `cursor` 传上一页的 `nextCursor`；不传 = 第一页。
   * 注意**不要**在这里限制 limit 的上限：服务端会 clamp（100），前端只负责传。
   */
  tasks: (opts: { status?: TaskStatus | ''; limit?: number; cursor?: string | null } = {}) => {
    const qs = new URLSearchParams();
    if (opts.status) qs.set('status', opts.status);
    if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
    if (opts.cursor) qs.set('cursor', opts.cursor);
    const query = qs.toString();
    return request<AdminTasksResponse>(`/api/admin/tasks${query ? `?${query}` : ''}`);
  },
  /** issue #115：某个任务的重活记录（任务列表展开处用）。 */
  taskOps: (taskId: string) => request<AdminTaskOpsResponse>(`/api/admin/tasks/${encodeURIComponent(taskId)}/ops`),
  /** issue #115：近 7 天按 kind 汇总（次数 + CPU / 内存 / 耗时的 avg 与 P90）。 */
  opsStats: () => request<AdminOpsStatsResponse>('/api/admin/ops-stats'),
  /** 重活令牌面板：当前已用份额与排队长度（开关关闭时 enabled=false）。 */
  heavyTokens: () => request<HeavyTokenStatus>('/api/admin/heavy-tokens'),
};

// ---------- 纯函数（便于单测，不依赖 DOM） ----------

/** 邀请码是否还能用：未过期且 used < maxUses。 */
export function isInviteUsable(invite: Invite, now: number = Date.now()): boolean {
  if (invite.usedCount >= invite.maxUses) return false;
  if (invite.expiresAt === null) return true;
  const expires = Date.parse(invite.expiresAt);
  // 解析不了按已过期处理（宁可显示不可用，也不让管理员以为能发）
  return Number.isFinite(expires) ? expires > now : false;
}

/** 邀请码过期时间的展示文案。 */
export function formatExpiry(expiresAt: string | null, now: number = Date.now()): string {
  if (expiresAt === null) return '不过期';
  const ts = Date.parse(expiresAt);
  if (!Number.isFinite(ts)) return '时间无效';
  return ts > now ? new Date(ts).toLocaleString('zh-CN') : `已于 ${new Date(ts).toLocaleString('zh-CN')} 过期`;
}

/** 字节数转人类可读（存储占用）。用 1024 进制，和后端 SUM(size) 的口径一致。
 *  容忍 null / undefined（issue #110 的 memory.peak 读不到就是 null）→ 显示「—」。 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  // 小于 10 保留一位小数，否则取整——卡片里数字不易过长
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[index]}`;
}

/** 毫秒 → 人类可读（issue #110：沙箱实测占用）。null（读不到）显示「—」，与 0 区分。 */
export function formatCpuMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}

/** 千分位，给卡片里的大数字用。 */
export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return value.toLocaleString('zh-CN');
}

// ---------- 按用户的限制（用户页） ----------

/** 每日 token 额度：≥ 1 亿用「亿」，否则千分位。null = 默认。 */
export function formatTokenBudget(tokens: number | null): string {
  if (tokens === null) return '默认';
  if (!Number.isFinite(tokens)) return '—';
  if (tokens >= 100_000_000) {
    const yi = tokens / 100_000_000;
    return `${Number.isInteger(yi) ? yi : yi.toFixed(1)} 亿`;
  }
  return formatCount(tokens);
}

/**
 * 表格里一行的限制摘要；null 显示默认，并把默认值带上（每日额度不猜数字）。
 * 兼容旧 api：响应里没有 `limits` 时按「三项都是默认」显示，而不是抛错白屏。
 */
export function formatUserLimits(limits?: UserLimits): string {
  const value = limits ?? EMPTY_USER_LIMITS;
  const show = (v: number | null, fallback: number | null): string =>
    v === null ? (fallback === null ? '默认' : `默认（${fallback}）`) : String(v);
  return [
    `并发 ${show(value.maxRunning, LIMITS.maxRunningPerUser)}`,
    `提交 ${show(value.submitsPerMinute, LIMITS.submitsPerMinute)}/分`,
    `额度 ${formatTokenBudget(value.dailyTokenBudget)}`,
  ].join(' · ');
}

/** 用户限制表单（三个输入框的字符串）。空串 = 用默认（提交 null）。 */
export interface UserLimitsFormValues {
  maxRunning: string;
  submitsPerMinute: string;
  dailyTokenBudget: string;
}

export interface UserLimitsFormErrors {
  maxRunning?: string;
  submitsPerMinute?: string;
  dailyTokenBudget?: string;
}

/** 前端即时校验（后端也会校验：正整数或 null）。 */
export function validateUserLimitsForm(input: UserLimitsFormValues): UserLimitsFormErrors {
  const errors: UserLimitsFormErrors = {};
  const check = (key: keyof UserLimitsFormValues, label: string): void => {
    const raw = input[key].trim();
    if (raw === '') return;
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > USER_LIMIT_MAX) {
      errors[key] = `${label}必须是 1 ~ ${USER_LIMIT_MAX} 的整数，留空 = 用默认`;
    }
  };
  check('maxRunning', '并发上限');
  check('submitsPerMinute', '每分钟提交');
  check('dailyTokenBudget', '每日额度');
  return errors;
}

/** 表单字符串 → PATCH body：三个字段都带上，空串 = null（恢复默认）。 */
export function toUpdateUserLimitsInput(input: UserLimitsFormValues): UpdateUserLimitsInput {
  const parse = (raw: string): number | null => (raw.trim() === '' ? null : Number(raw.trim()));
  return {
    maxRunning: parse(input.maxRunning),
    submitsPerMinute: parse(input.submitsPerMinute),
    dailyTokenBudget: parse(input.dailyTokenBudget),
  };
}

/**
 * 只带「和打开编辑时不一样」的字段（空的 = 恢复该项默认）。
 * 两个管理员同时改不同字段时，后保存的人不会把前一个人刚改的值覆盖回旧值。
 */
export function diffUserLimitsInput(
  values: UserLimitsFormValues,
  initial: UserLimitsFormValues,
): UpdateUserLimitsInput {
  const full = toUpdateUserLimitsInput(values);
  const patch: UpdateUserLimitsInput = {};
  if (values.maxRunning.trim() !== initial.maxRunning.trim()) patch.maxRunning = full.maxRunning;
  if (values.submitsPerMinute.trim() !== initial.submitsPerMinute.trim()) patch.submitsPerMinute = full.submitsPerMinute;
  if (values.dailyTokenBudget.trim() !== initial.dailyTokenBudget.trim()) patch.dailyTokenBudget = full.dailyTokenBudget;
  return patch;
}

/** 用户的当前值 → 表单字符串（null / 缺字段 → 空串）。 */
export function toUserLimitsFormValues(limits?: UserLimits): UserLimitsFormValues {
  const value = limits ?? EMPTY_USER_LIMITS;
  const show = (v: number | null): string => (v === null ? '' : String(v));
  return {
    maxRunning: show(value.maxRunning),
    submitsPerMinute: show(value.submitsPerMinute),
    dailyTokenBudget: show(value.dailyTokenBudget),
  };
}

/** 邀请码输入的最大使用次数 / 有效天数校验（前端即时反馈，后端也会校验）。 */
export interface InviteFormErrors {
  maxUses?: string;
  expiresInDays?: string;
}

export function validateInviteForm(input: { maxUses: string; expiresInDays: string }): InviteFormErrors {
  const errors: InviteFormErrors = {};
  const uses = input.maxUses.trim();
  if (uses !== '') {
    if (!/^\d+$/.test(uses) || Number(uses) < 1) errors.maxUses = '必须是 ≥ 1 的整数';
  }
  const days = input.expiresInDays.trim();
  if (days !== '') {
    if (!/^\d+$/.test(days) || Number(days) < 1) errors.expiresInDays = '必须是 ≥ 1 的整数';
  }
  return errors;
}

/** 把表单字符串转成请求体：留空就不传（让后端用默认值）。 */
export function toCreateInviteInput(input: { maxUses: string; expiresInDays: string }): CreateInviteInput {
  const out: CreateInviteInput = {};
  if (input.maxUses.trim() !== '') out.maxUses = Number(input.maxUses.trim());
  if (input.expiresInDays.trim() !== '') out.expiresInDays = Number(input.expiresInDays.trim());
  return out;
}
