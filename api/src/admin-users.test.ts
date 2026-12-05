// 管理后台「用户」页的限制接口：GET /api/admin/users 带 limits、PATCH /api/admin/users/:id/limits。
//
// 鉴权用 options.authorize 注入（与 admin-system 的测法一致），不启真 MySQL / Redis：
//   1. 非管理员 → 403（preHandler 真的挂在路由上）
//   2. 值非法 / 未知字段 / 空请求体 → 400
//   3. null = 恢复默认（写库的三列都变 NULL）
//   4. 改动写日志（含 adminId / targetUserId / before → after）
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import type { Redis } from 'ioredis';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { buildApp } from './app.js';
import { registerAdminTaskRoutes } from './admin-tasks.js';
import { HttpError } from './http-error.js';

// 公开形状（request.authUser 用）
const createdAt = new Date('2026-12-01T00:00:00.000Z');
const admin = { id: 1, email: 'admin@example.test', role: 'admin' as const, createdAt: createdAt.toISOString() };
const ordinary = { id: 2, email: 'user@example.test', role: 'user' as const, createdAt: createdAt.toISOString() };
// 数据库行形状（SELECT 出来的列名是 created_at: Date）
const adminRow = { ...admin, created_at: createdAt };
const ordinaryRow = { ...ordinary, created_at: createdAt };

interface Call {
  sql: string;
  params: unknown[];
}

/** 内存里的 users 行：只实现本文件用到的两条 SELECT + 一条 UPDATE。 */
function fakeMysql(rows: Array<Record<string, unknown>>): { pool: Pool; calls: Call[]; updates: unknown[][] } {
  const calls: Call[] = [];
  const updates: unknown[][] = [];
  const listRow = (row: Record<string, unknown>) => ({
    max_running: null,
    submits_per_minute: null,
    daily_token_budget: null,
    ...row,
  });

  async function execute(sql: string, params: unknown[] = []): Promise<[RowDataPacket[]]> {
    calls.push({ sql, params });
    if (/FROM users ORDER BY id DESC/.test(sql)) {
      return [rows.map(listRow) as RowDataPacket[]];
    }
    if (/FROM users WHERE id = \?/.test(sql)) {
      const id = Number(params[0]);
      const found = rows.find((row) => row.id === id);
      return [(found ? [listRow(found)] : []) as RowDataPacket[]];
    }
    if (/UPDATE users SET max_running/.test(sql)) {
      updates.push(params);
      const id = Number(params[3]);
      const row = rows.find((item) => item.id === id);
      if (row) {
        row.max_running = params[0];
        row.submits_per_minute = params[1];
        row.daily_token_budget = params[2];
      }
      return [[]];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }

  const connection = {
    execute,
    beginTransaction: async () => undefined,
    commit: async () => undefined,
    rollback: async () => undefined,
    release: () => undefined,
  };
  const pool = { execute, getConnection: async () => connection } as unknown as Pool;
  return { pool, calls, updates };
}

/** 记录日志行的 pino 目的地。 */
function captureLogger(): { logger: { level: string; stream: { write: (line: string) => void } }; lines: string[] } {
  const lines: string[] = [];
  return {
    logger: { level: 'info', stream: { write: (line: string) => { lines.push(line); } } },
    lines,
  };
}

function appWith(
  mysql: Pool,
  authorize: (request: { authUser?: unknown }) => Promise<void>,
  logStream?: { level: string; stream: { write: (line: string) => void } },
) {
  const app = buildApp({ mysql: async () => {}, redis: async () => {}, rabbitmq: async () => {} }, logStream);
  onTestFinished(() => app.close());
  registerAdminTaskRoutes(app, { mysql, redis: {} as Redis, authorize: authorize as never });
  return app;
}

const allowAdmin = async (request: { authUser?: unknown }): Promise<void> => {
  request.authUser = admin;
};

afterEach(() => {
  // 每个用例自己关 app（onTestFinished），这里只兜底清状态
});

describe('GET /api/admin/users：带三项限制的原始值', () => {
  it('NULL 原样返回（前端显示「默认」），覆盖值原样返回', async () => {
    const { pool } = fakeMysql([
      { ...adminRow, max_running: 5, submits_per_minute: null, daily_token_budget: '900000000' },
      { ...ordinaryRow },
    ]);
    const app = appWith(pool, allowAdmin);
    const res = await app.inject('/api/admin/users');

    expect(res.statusCode).toBe(200);
    const { users } = res.json() as { users: Array<{ email: string; limits: Record<string, number | null> }> };
    expect(users.map((user) => user.email)).toEqual([admin.email, ordinary.email]);
    expect(users[0]?.limits).toEqual({ maxRunning: 5, submitsPerMinute: null, dailyTokenBudget: 900_000_000 });
    expect(users[1]?.limits).toEqual({ maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null });
  });
});

describe('PATCH /api/admin/users/:id/limits', () => {
  it('非管理员 → 403', async () => {
    const { pool } = fakeMysql([{ ...ordinaryRow }]);
    const app = appWith(pool, async (request) => {
      request.authUser = ordinary;
      throw new HttpError(403, 'FORBIDDEN', '需要管理员权限');
    });
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${ordinary.id}/limits`,
      payload: { maxRunning: 4 },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: { code: 'FORBIDDEN', message: '需要管理员权限' } });
  });

  it('未登录 → 401', async () => {
    const { pool } = fakeMysql([{ ...ordinaryRow }]);
    const app = appWith(pool, async () => {
      throw new HttpError(401, 'UNAUTHENTICATED', '请先登录');
    });
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${ordinary.id}/limits`,
      payload: { maxRunning: 4 },
    });
    expect(res.statusCode).toBe(401);
  });

  it('管理员改一项：只改这一项，其余保持；写库参数正确', async () => {
    const { pool, updates } = fakeMysql([
      { ...ordinaryRow, max_running: 2, submits_per_minute: 6, daily_token_budget: 100 },
    ]);
    const app = appWith(pool, allowAdmin);
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${ordinary.id}/limits`,
      payload: { maxRunning: 10 },
    });

    expect(res.statusCode).toBe(200);
    expect((res.json() as { user: { limits: unknown } }).user.limits).toEqual({
      maxRunning: 10,
      submitsPerMinute: 6,
      dailyTokenBudget: 100,
    });
    expect(updates).toEqual([[10, 6, 100, ordinary.id]]);
  });

  it('null = 恢复默认：三列都写成 NULL', async () => {
    const { pool, updates } = fakeMysql([
      { ...ordinaryRow, max_running: 2, submits_per_minute: 6, daily_token_budget: 100 },
    ]);
    const app = appWith(pool, allowAdmin);
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${ordinary.id}/limits`,
      payload: { maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null },
    });

    expect(res.statusCode).toBe(200);
    expect((res.json() as { user: { limits: unknown } }).user.limits).toEqual({
      maxRunning: null,
      submitsPerMinute: null,
      dailyTokenBudget: null,
    });
    expect(updates).toEqual([[null, null, null, ordinary.id]]);
  });

  it('值非法 / 未知字段 / 空请求体 → 400（不写库）', async () => {
    const { pool, updates } = fakeMysql([{ ...ordinaryRow }]);
    const app = appWith(pool, allowAdmin);
    for (const payload of [{ maxRunning: 0 }, { maxRunning: '3' }, { foo: 1 }, {}]) {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${ordinary.id}/limits`,
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(updates).toEqual([]);
  });

  it('用户不存在 → 404；用户 ID 不合法 → 400', async () => {
    const { pool } = fakeMysql([{ ...ordinaryRow }]);
    const app = appWith(pool, allowAdmin);
    const missing = await app.inject({
      method: 'PATCH',
      url: '/api/admin/users/999/limits',
      payload: { maxRunning: 4 },
    });
    expect(missing.statusCode).toBe(404);

    const badId = await app.inject({
      method: 'PATCH',
      url: '/api/admin/users/1abc/limits',
      payload: { maxRunning: 4 },
    });
    expect(badId.statusCode).toBe(400);
  });

  it('改动写日志：adminId / targetUserId / before → after', async () => {
    const { pool } = fakeMysql([{ ...ordinaryRow, max_running: 2 }]);
    const { logger, lines } = captureLogger();
    const app = appWith(pool, allowAdmin, logger);
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${ordinary.id}/limits`,
      payload: { maxRunning: 12 },
    });
    expect(res.statusCode).toBe(200);
    const entry = lines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((parsed) => parsed?.msg === 'Admin updated user limits');
    expect(entry).toBeTruthy();
    expect(entry).toMatchObject({
      adminId: admin.id,
      adminEmail: admin.email,
      targetUserId: ordinary.id,
      targetEmail: ordinary.email,
      before: { maxRunning: 2, submitsPerMinute: null, dailyTokenBudget: null },
      after: { maxRunning: 12, submitsPerMinute: null, dailyTokenBudget: null },
    });
  });
});
