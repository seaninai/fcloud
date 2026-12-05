import { REDIS_KEYS, TASK_STATUSES } from '@fcloud/shared';
import type { TaskStatus, User } from '@fcloud/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { authenticatedUser, createAuthHooks } from './auth.js';
import { HttpError } from './http-error.js';
import { taskColumns, toTask } from './task-data.js';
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

function parseLimit(value: unknown): number {
  if (value === undefined) return 50;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const limit = Number(value);
    if (Number.isSafeInteger(limit) && limit > 0) return limit;
  }
  throw new HttpError(400, 'BAD_REQUEST', 'limit 必须是正整数');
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

  app.get<{ Querystring: { status?: unknown; limit?: unknown } }>(
    '/api/admin/tasks', { preHandler: requireAdmin }, async (request) => {
      const { status, limit } = request.query;
      if (status !== undefined && !TASK_STATUSES.some((allowed) => allowed === status)) {
        throw new HttpError(400, 'BAD_REQUEST', '无效的任务状态');
      }

      const taskLimit = parseLimit(limit);
      const [rows] = await mysql.query<TaskRow[]>(
        `SELECT ${taskColumns} FROM tasks ${status === undefined ? '' : 'WHERE status = ?'}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
        status === undefined ? [taskLimit] : [status, taskLimit],
      );
      return { tasks: rows.map(toTask) };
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
