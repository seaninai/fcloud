// 按用户限制（users.max_running / submits_per_minute / daily_token_budget）的解析与校验。
//
// 重点：
//   - NULL = 用全站默认（2 / 6 / DAILY_TOKEN_BUDGET_PER_USER）
//   - 覆盖值只接受 >= 1 的安全整数；0 / 负数 / 脏数据一律当「没设置」（回落默认）
//   - PATCH 只接受三个已知字段，null = 恢复默认
import { describe, expect, it } from 'vitest';
import type { Pool } from 'mysql2/promise';
import { LIMITS } from '@fcloud/shared';
import { HttpError } from './http-error.js';
import {
  defaultUserLimits,
  effectiveUserLimits,
  parseUserLimitPatch,
  readUserLimits,
  sanitizeOverride,
  toUserLimitOverrides,
} from './user-limits.js';

const DEFAULTS = defaultUserLimits(300_000_000);

/** 只回答一条 SELECT 的 MySQL 替身。 */
function dbWith(row: unknown): Pool {
  return {
    execute: async () => [row === undefined ? [] : [row]],
  } as unknown as Pool;
}

describe('sanitizeOverride：覆盖值只接受 >= 1 的安全整数', () => {
  it('正常值原样返回', () => {
    expect(sanitizeOverride(5)).toBe(5);
    expect(sanitizeOverride('7')).toBe(7);
  });

  it('NULL / undefined / 0 / 负数 / 小数 / 非数字 / 超出安全整数 → null（当没设置）', () => {
    for (const value of [null, undefined, 0, -1, 1.5, 'abc', Number.MAX_SAFE_INTEGER + 2]) {
      expect(sanitizeOverride(value), String(value)).toBeNull();
    }
  });
});

describe('effectiveUserLimits：NULL 用默认、覆盖优先', () => {
  it('三项全 NULL → 全部回落默认', () => {
    expect(effectiveUserLimits({ maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null }, DEFAULTS)).toEqual({
      maxRunning: LIMITS.maxRunningPerUser,
      submitsPerMinute: LIMITS.submitsPerMinute,
      dailyTokenBudget: 300_000_000,
    });
  });

  it('只覆盖一项时，其余仍是默认', () => {
    expect(effectiveUserLimits({ maxRunning: 10, submitsPerMinute: null, dailyTokenBudget: null }, DEFAULTS)).toEqual({
      maxRunning: 10,
      submitsPerMinute: LIMITS.submitsPerMinute,
      dailyTokenBudget: 300_000_000,
    });
  });
});

describe('toUserLimitOverrides / readUserLimits', () => {
  it('行里的字符串数字（BIGINT）也能解析', () => {
    expect(toUserLimitOverrides({ max_running: 4, submits_per_minute: '60', daily_token_budget: '500000000' })).toEqual({
      maxRunning: 4,
      submitsPerMinute: 60,
      dailyTokenBudget: 500_000_000,
    });
  });

  it('行里的 0 当没设置（防止手改库写进 0 导致「永远不让用」）', () => {
    expect(toUserLimitOverrides({ max_running: 0, submits_per_minute: 0, daily_token_budget: 0 })).toEqual({
      maxRunning: null,
      submitsPerMinute: null,
      dailyTokenBudget: null,
    });
  });

  it('读库：有覆盖用覆盖', async () => {
    const db = dbWith({ max_running: 8, submits_per_minute: 30, daily_token_budget: null });
    await expect(readUserLimits(db, 7, DEFAULTS)).resolves.toEqual({
      maxRunning: 8,
      submitsPerMinute: 30,
      dailyTokenBudget: 300_000_000,
    });
  });

  it('读库：用户不存在 → 全默认（调用方自己决定报 401 / 404）', async () => {
    await expect(readUserLimits(dbWith(undefined), 7, DEFAULTS)).resolves.toEqual(DEFAULTS);
  });
});

describe('parseUserLimitPatch：管理员 PATCH 的请求体校验', () => {
  it('三项都合法（含 null）', () => {
    expect(parseUserLimitPatch({ maxRunning: 10, submitsPerMinute: null, dailyTokenBudget: 500_000_000 })).toEqual({
      maxRunning: 10,
      submitsPerMinute: null,
      dailyTokenBudget: 500_000_000,
    });
  });

  it('只给一项：只返回这一项', () => {
    expect(parseUserLimitPatch({ submitsPerMinute: 60 })).toEqual({ submitsPerMinute: 60 });
  });

  it('边界值 1 和 1e9 合法', () => {
    expect(parseUserLimitPatch({ maxRunning: 1, dailyTokenBudget: 1_000_000_000 })).toEqual({
      maxRunning: 1,
      dailyTokenBudget: 1_000_000_000,
    });
  });

  const bad: Array<[string, unknown]> = [
    ['空对象', {}],
    ['null 请求体', null],
    ['数组', [1]],
    ['字符串', 'x'],
    ['未知字段', { maxRunning: 2, foo: 1 }],
    ['0', { maxRunning: 0 }],
    ['负数', { maxRunning: -1 }],
    ['小数', { maxRunning: 1.5 }],
    ['字符串值', { maxRunning: '3' }],
    ['超过上限', { dailyTokenBudget: 1_000_000_001 }],
  ];

  it.each(bad)('%s → 400', (_label, body) => {
    let error: unknown;
    try {
      parseUserLimitPatch(body);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).statusCode).toBe(400);
  });
});
