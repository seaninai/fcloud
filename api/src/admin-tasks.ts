import { REDIS_KEYS, TASK_STATUSES } from '@fcloud/shared';
import type { TaskStatus, User } from '@fcloud/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { authenticatedUser, createAuthHooks } from './auth.js';
import { HttpError } from './http-error.js';
import { taskColumns, isResourceId, toTask } from './task-data.js';
import type { TaskRow } from './task-data.js';
import { parseUserLimitPatch, toUserLimitOverrides } from './user-limits.js';
import type { UserLimitOverrides } from './user-limits.js';
import { toUser } from './users.js';
import type { UserRow } from './users.js';

interface AdminTaskOptions {
  mysql: Pool;
  redis: Redis;
  /** 测试注入用：替换 requireAdmin（生产不传，走真会话 + role 校验）。 */
  authorize?: (request: FastifyRequest) => Promise<void>;
}

/**
 * issue #38：任务列表分页（keyset / cursor）。
 *
 * ## 为什么是 cursor 而不是 OFFSET
 *
 * 列表按 `created_at DESC, id DESC` 排。OFFSET 分页有两个硬问题：
 *   1. 翻页期间有新任务插入 → 后面的页整体错位，用户会看到重复或漏掉的条目；
 *   2. OFFSET 越大扫得越多（MySQL 仍要读出前 N 行再丢弃），任务表涨到几万行后翻到后面很慢。
 *
 * cursor 直接用 `(created_at, id) < (?, ?)` 续接，天然不受新增影响，也不需要扫偏移量。
 * 元组比较 `(a, b) < (?, ?)` 在 MySQL 上是「逐列比较」，与 `ORDER BY created_at DESC, id DESC` 完全对应。
 *
 * ## 兼容
 *
 * `limit` 不传时保持**改造前的行为**：默认 50 条。这是真正的向后兼容
 * （现有调用方拿到的就是 50 条，不是"全部"）。非法值（`-1` / `abc`）也退回默认，
 * 不返回 400 —— 分页参数是展示细节，不该让整个后台页报错。
 */
export const ADMIN_TASKS_DEFAULT_LIMIT = 50;
/** issue #38：上限 100（服务端 clamp，不报错）。 */
export const ADMIN_TASKS_MAX_LIMIT = 100;
/** 前端每页条数（issue #38）。 */
export const ADMIN_TASKS_PAGE_SIZE = 20;

/**
 * 解析 limit：不传 → 默认 50；非数字 / ≤0 → 默认 50（不 400）；超过 100 → clamp 到 100。
 */
export function parseAdminTasksLimit(value: unknown): number {
  if (value === undefined || value === null) return ADMIN_TASKS_DEFAULT_LIMIT;
  if (typeof value !== 'string' && typeof value !== 'number') return ADMIN_TASKS_DEFAULT_LIMIT;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return ADMIN_TASKS_DEFAULT_LIMIT;
  const limit = Number(text);
  if (!Number.isSafeInteger(limit) || limit < 1) return ADMIN_TASKS_DEFAULT_LIMIT;
  return Math.min(limit, ADMIN_TASKS_MAX_LIMIT);
}

/**
 * 解析 cursor：只接受与任务 id 同形状的资源 id（26 位、base32 字母表）。
 * 不合法 → null（当作「从头开始」），不 400。
 *
 * 注意 cursor 只是**上一页最后一条的 id**，真实排序键 `created_at` 由 SQL 子查询取回，
 * 这样调用方不需要把时间戳塞进游标。
 */
export function parseAdminTasksCursor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return isResourceId(text) ? text : null;
}

/** 用户行 + 三个限制覆盖列（NULL = 用全站默认）。 */
interface AdminUserRow extends UserRow {
  max_running: number | string | null;
  submits_per_minute: number | string | null;
  daily_token_budget: number | string | null;
}

/** 后台「用户」页的一行：公开字段 + 三项限制的**原始值**（null = 默认）。 */
export interface AdminUser extends User {
  limits: UserLimitOverrides;
}

interface StatusCountRow extends RowDataPacket {
  status: TaskStatus;
  task_count: number | string;
  today_count: number | string;
}

interface UsageCountRow extends RowDataPacket {
  user_count: number | string;
  artifact_bytes: number | string;
}

/** issue #77：按用户当日用量（只有邮箱与数字，不含会话内容）。 */
interface UserUsageRow extends RowDataPacket {
  email: string;
  tokens: number | string;
}

function readCount(value: number | string): number {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid admin statistic.');
  return count;
}

/** 路径里的用户 id：只接受正安全整数（避免把 '1abc' 之类传给 MySQL）。 */
function parseUserId(value: string): number {
  if (!/^\d+$/.test(value)) throw new HttpError(400, 'BAD_REQUEST', '用户 ID 不合法');
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'BAD_REQUEST', '用户 ID 不合法');
  return id;
}

export function registerAdminTaskRoutes(app: FastifyInstance, options: AdminTaskOptions): void {
  const { mysql, redis } = options;
  const requireAdmin = options.authorize ?? createAuthHooks(options).requireAdmin;

  const adminUserColumns = 'id, email, role, created_at, max_running, submits_per_minute, daily_token_budget';
  const toAdminUser = (row: AdminUserRow): AdminUser => ({ ...toUser(row), limits: toUserLimitOverrides(row) });

  app.get('/api/admin/users', { preHandler: requireAdmin }, async () => {
    const [rows] = await mysql.execute<AdminUserRow[]>(`SELECT ${adminUserColumns} FROM users ORDER BY id DESC`);
    return { users: rows.map(toAdminUser) };
  });

  // 按用户的限制覆盖（压测 / 临时提额）：null = 恢复全站默认。
  // 只有管理员能改；每次改动都写一条日志（谁改的、改的谁、旧值 → 新值）。
  // 事务 + 行锁：两个管理员同时改同一个用户时，后一个会等前一个提交，避免互相覆盖丢字段。
  app.patch<{ Params: { id: string }; Body: unknown }>(
    '/api/admin/users/:id/limits', { preHandler: requireAdmin }, async (request) => {
      const admin = authenticatedUser(request);
      const userId = parseUserId(request.params.id);
      const patch = parseUserLimitPatch(request.body);

      const connection = await mysql.getConnection();
      try {
        await connection.beginTransaction();
        const [rows] = await connection.execute<AdminUserRow[]>(
          `SELECT ${adminUserColumns} FROM users WHERE id = ? FOR UPDATE`,
          [userId],
        );
        const row = rows[0];
        if (!row) throw new HttpError(404, 'NOT_FOUND', '用户不存在');
        const before = toUserLimitOverrides(row);
        const after: UserLimitOverrides = {
          maxRunning: 'maxRunning' in patch ? patch.maxRunning! : before.maxRunning,
          submitsPerMinute: 'submitsPerMinute' in patch ? patch.submitsPerMinute! : before.submitsPerMinute,
          dailyTokenBudget: 'dailyTokenBudget' in patch ? patch.dailyTokenBudget! : before.dailyTokenBudget,
        };
        await connection.execute(
          'UPDATE users SET max_running = ?, submits_per_minute = ?, daily_token_budget = ? WHERE id = ?',
          [after.maxRunning, after.submitsPerMinute, after.dailyTokenBudget, userId],
        );
        await connection.commit();
        request.log.info(
          {
            adminId: admin.id,
            adminEmail: admin.email,
            targetUserId: userId,
            targetEmail: row.email,
            before,
            after,
          },
          'Admin updated user limits',
        );
        return { user: { ...toUser(row), limits: after } };
      } catch (error) {
        await connection.rollback().catch(() => undefined);
        throw error;
      } finally {
        connection.release();
      }
    },
  );

  app.get<{ Querystring: { status?: unknown; limit?: unknown; cursor?: unknown } }>(
    '/api/admin/tasks', { preHandler: requireAdmin }, async (request) => {
      const { status, limit, cursor } = request.query;
      if (status !== undefined && !TASK_STATUSES.some((allowed) => allowed === status)) {
        throw new HttpError(400, 'BAD_REQUEST', '无效的任务状态');
      }

      const taskLimit = parseAdminTasksLimit(limit);
      const after = parseAdminTasksCursor(cursor);

      // keyset 分页：多取一条用来判断「还有没有下一页」，返回时再丢掉。
      //
      // cursor 只是 id，排序键 created_at 用 `(SELECT created_at FROM tasks WHERE id = ?)` 取回，
      // 这样调用方不需要把时间戳塞进游标。**不用 OFFSET**：翻页期间新增任务会让后面的页错位。
      //
      // 参数一律走占位符；LIMIT 的值已经 clamp 过（1..100），拼进 SQL 安全。
      const where: string[] = [];
      const params: unknown[] = [];
      if (status !== undefined) {
        where.push('status = ?');
        params.push(status);
      }
      if (after !== null) {
        // (created_at, id) < (游标行的 created_at, 游标 id)：与 ORDER BY created_at DESC, id DESC 对应
        where.push(`(created_at, id) < ((SELECT c.created_at FROM tasks c WHERE c.id = ?), ?)`);
        params.push(after, after);
      }
      const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

      const [rows] = await mysql.query<TaskRow[]>(
        `SELECT ${taskColumns} FROM tasks ${whereSql}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
        [...params, taskLimit + 1],
      );

      const hasMore = rows.length > taskLimit;
      const page = hasMore ? rows.slice(0, taskLimit) : rows;
      return {
        tasks: page.map(toTask),
        // nextCursor = 本页最后一条的 id；null = 到底了
        nextCursor: hasMore && page.length > 0 ? page[page.length - 1]!.id : null,
      };
    },
  );

  app.get('/api/admin/stats', { preHandler: requireAdmin }, async () => {
    const utcDate = new Date(Date.now()).toISOString().slice(0, 10);
    const [[[usage]], [statusCounts], tokens, [userUsage]] = await Promise.all([
      // Storage is the sum of recorded byte sizes for all artifact kinds.
      mysql.execute<UsageCountRow[]>(`
        SELECT (SELECT COUNT(*) FROM users) AS user_count,
          (SELECT COALESCE(SUM(size), 0) FROM artifacts) AS artifact_bytes
      `),
      mysql.execute<StatusCountRow[]>(`
        SELECT status, COUNT(*) AS task_count,
          COUNT(CASE WHEN created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 DAY)
            THEN 1 END) AS today_count
        FROM tasks GROUP BY status
      `, [utcDate, utcDate]),
      redis.get(REDIS_KEYS.tokensDaily(utcDate.replaceAll('-', ''))),
      // issue #77：按用户当日用量。**只取邮箱 + 数字**：不 join messages、
      // 不取 prompt / summary，后台看不到任何对话内容。
      // 数据源是 tasks 表当天已结束任务的 token 合计（对话回合的消耗记在 Redis 里，
      // 按用户扫键不可行，这里只给任务维度的口径，页面上会注明）。
      mysql.execute<UserUsageRow[]>(`
        SELECT u.email AS email,
          CAST(COALESCE(SUM(t.tokens_in + t.tokens_out), 0) AS UNSIGNED) AS tokens
        FROM tasks t JOIN users u ON u.id = t.user_id
        WHERE t.created_at >= ? AND t.created_at < DATE_ADD(?, INTERVAL 1 DAY)
        GROUP BY u.id, u.email
        HAVING tokens > 0
        ORDER BY tokens DESC
        LIMIT 20
      `, [utcDate, utcDate]),
    ]);

    if (!usage) throw new Error('Missing admin statistics.');
    const tasksByStatus = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as Record<TaskStatus, number>;
    let todayTaskCount = 0;
    for (const { status, task_count, today_count } of statusCounts) {
      tasksByStatus[status] = readCount(task_count);
      todayTaskCount += readCount(today_count);
    }

    return {
      userCount: readCount(usage.user_count),
      todayTaskCount,
      tasksByStatus,
      todayTokens: readCount(tokens ?? 0),
      artifactBytes: readCount(usage.artifact_bytes),
      /**
       * issue #77：当日任务用量前 20 名（邮箱 + token 数）。
       * **只含邮箱与数字**，不含任何对话内容 / 任务描述。
       */
      topUserUsageByTask: userUsage.map((row) => ({
        email: String(row.email),
        tokens: readCount(row.tokens),
      })),
    };
  });
}
