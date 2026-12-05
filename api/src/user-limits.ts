// 按用户的限制覆盖（users 表的三个可空列）。
//
// NULL = 没设置，用全站默认：
//   maxRunning        默认 LIMITS.maxRunningPerUser
//   submitsPerMinute  默认 LIMITS.submitsPerMinute
//   dailyTokenBudget  默认 config.dailyTokenBudgetPerUser
//
// 三列都从同一个地方解析（api 提交路径、对话回合的 build 路径都用它），
// 避免「并发读了覆盖、频率忘了读」这种半生效。
import { LIMITS } from '@fcloud/shared';
import type { RowDataPacket } from 'mysql2/promise';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { HttpError } from './http-error.js';

/** users 表里三个可空覆盖列的原始值（NULL = 用默认）。 */
export interface UserLimitOverrides {
  maxRunning: number | null;
  submitsPerMinute: number | null;
  dailyTokenBudget: number | null;
}

/** 解析后的值：每一处限制都一定有一个具体的数字。 */
export type EffectiveUserLimits = {
  [K in keyof UserLimitOverrides]: number;
};

/** 全站默认（dailyTokenBudget 来自配置，其余来自 shared 常量）。 */
export interface UserLimitDefaults {
  maxRunning: number;
  submitsPerMinute: number;
  dailyTokenBudget: number;
}

interface UserLimitRow extends RowDataPacket {
  max_running: number | string | null;
  submits_per_minute: number | string | null;
  daily_token_budget: number | string | null;
}

/** 覆盖值只接受 >= 1 的安全整数；其它（0、负数、脏数据）一律当没设置（回落默认）。 */
export function sanitizeOverride(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) return null;
  return n;
}

export function defaultUserLimits(dailyTokenBudget: number): UserLimitDefaults {
  return {
    maxRunning: LIMITS.maxRunningPerUser,
    submitsPerMinute: LIMITS.submitsPerMinute,
    dailyTokenBudget,
  };
}

export function effectiveUserLimits(
  overrides: UserLimitOverrides,
  defaults: UserLimitDefaults,
): EffectiveUserLimits {
  return {
    maxRunning: overrides.maxRunning ?? defaults.maxRunning,
    submitsPerMinute: overrides.submitsPerMinute ?? defaults.submitsPerMinute,
    dailyTokenBudget: overrides.dailyTokenBudget ?? defaults.dailyTokenBudget,
  };
}

export function toUserLimitOverrides(row: {
  max_running: number | string | null;
  submits_per_minute: number | string | null;
  daily_token_budget: number | string | null;
}): UserLimitOverrides {
  return {
    maxRunning: sanitizeOverride(row.max_running),
    submitsPerMinute: sanitizeOverride(row.submits_per_minute),
    dailyTokenBudget: sanitizeOverride(row.daily_token_budget),
  };
}

/**
 * 读一个用户的三项覆盖并解析成有效值。
 *
 * 用户不存在时回落默认（调用方随后会按自己的语义报 401 / 404）；
 * 读库失败直接抛出 —— 额度 / 频率判断不能静默降级成「无限」。
 */
export async function readUserLimits(
  db: Pool | PoolConnection,
  userId: number,
  defaults: UserLimitDefaults,
): Promise<EffectiveUserLimits> {
  const [rows] = await db.execute<UserLimitRow[]>(
    'SELECT max_running, submits_per_minute, daily_token_budget FROM users WHERE id = ?',
    [userId],
  );
  const overrides = rows[0] ? toUserLimitOverrides(rows[0]) : { maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null };
  return effectiveUserLimits(overrides, defaults);
}

// ---------------------------------------------------------------- 管理员修改（PATCH 的入参）

/** PATCH /api/admin/users/:id/limits 的请求体：只带要改的项；null = 恢复默认。 */
export interface UserLimitPatch {
  maxRunning?: number | null;
  submitsPerMinute?: number | null;
  dailyTokenBudget?: number | null;
}

/** 覆盖值的上限（防手滑：例如把「每分钟提交」填成 1e9）。 */
const MAX_OVERRIDE = 1_000_000_000;

function parseOverrideValue(raw: unknown, field: string): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_OVERRIDE) {
    throw new HttpError(400, 'BAD_REQUEST', `${field} 必须是 1 ~ ${MAX_OVERRIDE} 的整数，或 null（恢复默认）`);
  }
  return raw;
}

/**
 * 校验并规范化 PATCH 的请求体。
 * - 只接受三个已知字段；一个都没有 → 400（空请求没有意义）
 * - 每项：正整数，或 null（恢复默认）
 */
export function parseUserLimitPatch(body: unknown): UserLimitPatch {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'BAD_REQUEST', '请求体必须是对象');
  }
  const input = body as Record<string, unknown>;
  const known = ['maxRunning', 'submitsPerMinute', 'dailyTokenBudget'] as const;
  for (const key of Object.keys(input)) {
    if (!(known as readonly string[]).includes(key)) throw new HttpError(400, 'BAD_REQUEST', `未知字段：${key}`);
  }
  if (Object.keys(input).length === 0) throw new HttpError(400, 'BAD_REQUEST', '至少给一项限制');

  const patch: UserLimitPatch = {};
  if ('maxRunning' in input) {
    patch.maxRunning = input.maxRunning === null ? null : parseOverrideValue(input.maxRunning, 'maxRunning');
  }
  if ('submitsPerMinute' in input) {
    patch.submitsPerMinute = input.submitsPerMinute === null ? null : parseOverrideValue(input.submitsPerMinute, 'submitsPerMinute');
  }
  if ('dailyTokenBudget' in input) {
    patch.dailyTokenBudget = input.dailyTokenBudget === null ? null : parseOverrideValue(input.dailyTokenBudget, 'dailyTokenBudget');
  }
  return patch;
}
