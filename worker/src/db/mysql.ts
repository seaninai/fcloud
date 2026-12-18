// MySQL 访问层（CONTRACTS §2）。worker 只写 running / verifying / 终态和 token 用量；
// 读任务、会话、历史消息。
import mysql from 'mysql2/promise';
import type { ArtifactKind, TaskStatus, TaskType } from '@fcloud/shared';
import { TERMINAL_STATUSES, isTerminal } from '@fcloud/shared';

export interface TaskRow {
  id: string;
  conversationId: string;
  userId: number;
  type: TaskType;
  status: TaskStatus;
  prompt: string;
  url: string | null;
  error: string | null;
  /** issue #81：本任务的交接摘要（agent 触发上下文压缩时写入）。 */
  handoff: string | null;
  attempt: number;
  tokensIn: number;
  tokensOut: number;
}

interface RawTaskRow {
  id: string;
  conversation_id: string;
  user_id: number;
  type: TaskType;
  status: TaskStatus;
  prompt: string;
  url: string | null;
  error: string | null;
  handoff: string | null;
  attempt: number;
  tokens_in: number;
  tokens_out: number;
}

const mapTask = (r: RawTaskRow): TaskRow => ({
  id: r.id,
  conversationId: r.conversation_id,
  userId: Number(r.user_id),
  type: r.type,
  status: r.status,
  prompt: r.prompt,
  url: r.url,
  error: r.error,
  handoff: r.handoff ?? null,
  attempt: Number(r.attempt),
  tokensIn: Number(r.tokens_in),
  tokensOut: Number(r.tokens_out),
});

/** 一个要放进沙箱的上传文件（uploads 表的一行）。 */
export interface TaskUpload {
  id: string;
  name: string;
  size: number;
  contentType: string;
  objectKey: string;
}

export interface Db {
  /** 读任务；不存在返回 null。 */
  getTask(taskId: string): Promise<TaskRow | null>;
  /** 任务是否已终态（重复投递时用它跳过）。 */
  isTerminal(taskId: string): Promise<boolean>;
  /**
   * 抢占开始执行。
   * - allowTakeover=false（默认）：只有 queued 能抢，防止重复投递并发执行。
   * - allowTakeover=true：连停在 running 的也接过来。**只用于 RabbitMQ 重投**
   *   （redelivered=true，说明上一个 worker 崩了、消息没 ack；CONTRACTS §3 要求从这一轮开头重做）。
   *   这里不用 attempt 判断：CONTRACTS 里 attempt 从 1 开始，`attempt > 0` 恒成立，会把普通重试也当成接管。
   * - attempt（issue #26）：传了就把当前 attempt 写回 tasks.attempt，让库里的值与消息一致、能看出跑了几次。
   *   只在抢占成功时写，抢不到（别的消费者已接手）不改库。
   * - bumpOnTakeover（2026-12-06 崩溃实验）：重投接管时把 attempt **加一**，让崩溃重跑也消耗重试额度。
   *   不加的话：worker 被 SIGKILL → broker 重投 → attempt 仍是 1 → `attempt < MAX_TASK_ATTEMPTS`
   *   永远成立 → 反复崩可以无限重跑、无限烧 token（线上实测复现）。
   *   加一之后，每次「接管并重新执行」都算一次尝试，`attempt > MAX_TASK_ATTEMPTS` 时由 lifecycle 判 failed。
   */
  markRunning(
    taskId: string,
    opts?: { allowTakeover?: boolean; attempt?: number; bumpOnTakeover?: boolean; requireStaleHeartbeatMs?: number },
  ): Promise<boolean>;
  /**
   * 运行中的心跳（2026-12 事故的租约）。每 30 秒调一次。
   *
   * 只改 running 的行（已进终态 / 被取消后不复活心跳）；失败不影响任务（调用方吞掉 warn）。
   */
  heartbeat(taskId: string): Promise<void>;
  /**
   * 这个任务的租约是否仍然新鲜（即：是不是另一个 worker 正在跑它）。
   *
   * 重投接管前问一句：回来了 true 就不接管，把消息推迟再问一次，而不是抢过来重做。
   * 字段 NULL（老数据 / 从没跑过）算「不新鲜」，允许接管（与迁移前行为一致）。
   *
   * 可选方法：单测里的假 db 可以不给，此时 lifecycle 退回「直接接管」（老行为）。
   */
  isHeartbeatFresh?(taskId: string, staleMs: number): Promise<boolean>;
  /** verifying。 */
  markVerifying(taskId: string): Promise<void>;
  /** 写终态 + url + error + token 用量；终态不可再改，所以带 status <> 终态 的条件。 */
  finishTask(opts: {
    taskId: string;
    status: 'done' | 'failed' | 'canceled';
    url?: string | null;
    error?: string | null;
    tokensIn?: number;
    tokensOut?: number;
    /** issue #81：本任务的交接摘要（没触发压缩就不传，不动库里的值）。 */
    handoff?: string | null;
    /**
     * issue #110 第 2 步：沙箱实测占用（按环节的 CPU / 内存峰值 / wall time）。
     * 不传 = 不动库里的值；传了则四项都写（其中个别项可以是 null = 这次没采到）。
     */
    sandboxUsage?: {
      agentCpuMs: number | null;
      verifyCpuMs: number | null;
      memPeakBytes: number | null;
      wallMs: number | null;
    };
  }): Promise<void>;
  /** 重试前把任务放回 queued（下次 markRunning 才能再抢到）。 */
  requeueTask(taskId: string): Promise<void>;
  /**
   * 同一会话里**最近一个已结束任务**的交接摘要（issue #81）。
   * 只取本任务之前、status 是终态、handoff 非空的那一条；没有返回 null。
   */
  previousHandoff(opts: { conversationId: string; beforeTaskId: string }): Promise<string | null>;
  /**
   * 3.7.0：本任务所在会话里、任务创建之前（含）用户上传过的文件（新的在前）。
   * 只返回任务所属用户自己的上传。可选方法：旧实现 / 假 db 没有就当没有附件。
   */
  listTaskUploads?(taskId: string): Promise<TaskUpload[]>;
  /** 读会话的最近历史消息，按 id 升序（拼上下文用）。 */
  getHistory(taskId: string): Promise<Array<{ role: 'user' | 'assistant' | 'tool' | 'system'; content: unknown }>>;
  /** 插入一条消息。 */
  insertMessage(opts: {
    conversationId: string;
    taskId: string | null;
    role: 'user' | 'assistant' | 'tool' | 'system';
    content: unknown;
  }): Promise<void>;
  /** 写一条产物索引。 */
  insertArtifact(opts: {
    taskId: string;
    kind: ArtifactKind;
    bucket: string;
    objectKey: string;
    size: number;
    contentType?: string | null;
  }): Promise<void>;
  /** 会话 updated_at 推到现在（左侧列表排序用）。 */
  touchConversation(conversationId: string): Promise<void>;
  /**
   * 读「关于这个用户」的原始输入（issue #82 第 5 条）：记忆 + 任务统计 + 最近任务。
   * 无痕会话或用户关了记忆时返回 null（worker 侧据此不注入）。
   * **返回 null 的另一种情况**：会话/用户不存在。
   */
  getUserProfileInputs(opts: {
    userId: number;
    conversationId: string;
  }): Promise<{
    memories: Array<{ topic: string; content: string }>;
    topTypes: Array<{ type: string; count: number }>;
    recentTasks: string[];
  } | null>;
  /**
   * 写一行重活记录（issue #115 / PR #128 之后补的令牌指标）。统计用，**调用方必须容忍失败**
   * （recorder 已吞异常）。
   *
   * `tokenWaitMs` / `tokenDegraded` 的语义见 db/migrations/008_task_ops_token_metrics.sql：
   * 前者 NULL = 不适用（开关关闭 / 该 kind 不占令牌），0 = 申请了立刻就拿到。
   */
  insertTaskOp(op: {
    taskId: string;
    kind: 'verify_browser' | 'verify_document' | 'verify_video' | 'render_video' | 'exec_heavy';
    cpuMs: number | null;
    memPeakBytes: number | null;
    /** 这段自己的内存增量（迁移 013）；null = 读不到，0 = 读到了没涨。 */
    memDeltaBytes?: number | null;
    /** 这段开始时的累计峰值（迁移 013）。 */
    memStartPeakBytes?: number | null;
    wallMs: number | null;
    ok: boolean;
    detail: string | null;
    /** 拿令牌排队等了多久；null = 不适用（开关关闭 / 非重活）。 */
    tokenWaitMs?: number | null;
    /** 等超时、没拿到令牌就照常执行。默认 false。 */
    tokenDegraded?: boolean;
    /**
     * 沙箱是否被 OOMKilled（issue #141）。**三态**：true / false / undefined（读不到 → 存 NULL）。
     * `false` 是有价值的正面证据（确实没 OOM），别写成 null。
     */
    oomKilled?: boolean | null;
    /** 内核 OOM 计数（读不到为 null）。 */
    oomCount?: number | null;
    /** 排水记录（issue #141）：`render->build/office 600s(acquired|timedout)`；null = 没参与。 */
    drain?: string | null;
  }): Promise<void>;
  /**
   * 告警用：最近 N 分钟内**终态**任务的失败 / 成功数（按 finished_at）。
   * 只统计 done + failed；canceled 是用户主动取消，不计入失败率分母。
   */
  getAlertTaskStats(sinceMinutes: number): Promise<{ failed: number; done: number }>;
  /**
   * 告警用：queued 状态停留超过 N 分钟的任务，按类型聚合。
   * 用 updated_at 而不是 created_at：容量等待 / 重试会让任务重新回到 queued（updated_at 自动刷新），
   * 这类「刚让回队列」的任务不该立刻算作排队过久。
   */
  getStaleQueuedTasks(olderThanMinutes: number): Promise<Array<{ type: string; count: number; oldestMinutes: number }>>;
  /** worker 存活时用的轻量探活。 */
  ping(): Promise<void>;
  close(): Promise<void>;
  /**
   * 该用户的每日 token 额度覆盖（users.daily_token_budget，按用户限制）。
   * null = 没设置（调用方回落 DAILY_TOKEN_BUDGET_PER_USER）。
   * **可选**：老测试替身 / 老调用方没有这个方法时，lifecycle 按「没设置」处理。
   */
  getUserDailyTokenBudget?(userId: number): Promise<number | null>;
}

/** 任务带进 agent 的会话历史条数上限（取最近的）。 */
export const HISTORY_LIMIT = 200;

/**
 * markRunning 的 WHERE 条件（导出便于单测）。
 *
 * 正常投递只能抢 queued；redelivered（上一个 worker 崩了）可以接管 queued / running /
 * **verifying**。verifying 必须包含：worker 在验收阶段被 kill -9 时任务停在 verifying，
 * 不能接管就会被 ack 掉、任务永远卡住（本地压测复现）。
 */
export function markRunningWhere(allowTakeover: boolean): string {
  return allowTakeover
    ? `(status = 'queued' OR status = 'running' OR status = 'verifying')`
    : `status = 'queued'`;
}

/**
 * markRunning 的 attempt 片段（导出便于单测）。
 *
 * `bumpOnTakeover` = 重投接管时 `GREATEST(attempt, ?) + 1`：
 * 用 GREATEST 是因为崩溃重投的消息 attempt 可能还是 1（同一轮重做），而库里已经被上一次接管推高过；
 * 加一是让「又一次接管并重新执行」也算一次尝试。
 */
export function markRunningAttemptClause(opts?: { attempt?: number; bumpOnTakeover?: boolean }): string {
  if (opts?.attempt == null) return '';
  return opts.bumpOnTakeover === true ? ', attempt = GREATEST(attempt, ?) + 1' : ', attempt = GREATEST(attempt, ?)';
}

/**
 * markRunning 的租约片段（导出便于单测）。
 *
 * 传了 requireStaleHeartbeatMs 就多一个条件：只有 heartbeat_at 为空（从没跑过）或已过期才能接管。
 * 用参数化而不是把数字拼进 SQL（值来自配置，不该进字符串）。
 */
export function markRunningLeaseClause(opts?: { requireStaleHeartbeatMs?: number }): string {
  return opts?.requireStaleHeartbeatMs != null
    ? ' AND (heartbeat_at IS NULL OR heartbeat_at < CURRENT_TIMESTAMP(3) - INTERVAL ? MICROSECOND)'
    : '';
}

/**
 * markRunning 的完整 SQL（导出便于单测数 `?`）。
 *
 * 只有这一处拼 SQL：占位符个数必须等于 markRunningParams 的长度，改任一半都要同步改另一半。
 */
export function markRunningSql(opts?: {
  allowTakeover?: boolean;
  attempt?: number;
  bumpOnTakeover?: boolean;
  requireStaleHeartbeatMs?: number;
}): string {
  const where = markRunningWhere(opts?.allowTakeover === true);
  const attemptClause = markRunningAttemptClause(opts);
  const leaseClause = markRunningLeaseClause(opts);
  return `UPDATE tasks SET status = 'running', started_at = CURRENT_TIMESTAMP(3), heartbeat_at = CURRENT_TIMESTAMP(3)${attemptClause}
         WHERE id = ? AND ${where}${leaseClause}`;
}

/**
 * markRunning 的参数顺序（导出便于单测）。顺序必须与 SQL 里的 ? 一一对应：
 *  attempt ? → id ? → INTERVAL ? MICROSECOND
 *
 * 曾经用 `params.unshift(staleUs)` 把租约参数塞到最前面，三参场景下 attempt / id / staleUs
 * 全错位（taskId 被当成 attempt、staleUs 被当成 id），租约条件永远不成立 —— 必须用 push。
 */
export function markRunningParams(
  taskId: string,
  opts?: { attempt?: number; bumpOnTakeover?: boolean; requireStaleHeartbeatMs?: number },
): unknown[] {
  const params: unknown[] = [];
  // 与 attemptClause 里的 GREATEST(attempt, ?) 对应
  if (opts?.attempt != null) params.push(opts.attempt);
  // 与 WHERE id = ? 对应
  params.push(taskId);
  // 与 INTERVAL ? MICROSECOND 对应：毫秒 → 微秒（push 而不是 unshift，不能抢到最前面）
  if (opts?.requireStaleHeartbeatMs != null) params.push(Math.round(opts.requireStaleHeartbeatMs) * 1000);
  return params;
}

export function createDb(url: string): Db {
  const pool = mysql.createPool({
    uri: url,
    connectionLimit: 8,
    timezone: 'Z',
    supportBigNumbers: true,
    bigNumberStrings: false,
  });

  const terminalList = TERMINAL_STATUSES.map((s) => `'${s}'`).join(',');

  return {
    async getTask(taskId) {
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        'SELECT id, conversation_id, user_id, type, status, prompt, url, error, attempt, tokens_in, tokens_out FROM tasks WHERE id = ?',
        [taskId],
      );
      const row = rows[0] as RawTaskRow | undefined;
      return row ? mapTask(row) : null;
    },

    async isTerminal(taskId) {
      const [rows] = await pool.query<mysql.RowDataPacket[]>('SELECT status FROM tasks WHERE id = ?', [taskId]);
      const status = (rows[0] as { status?: TaskStatus } | undefined)?.status;
      return status ? isTerminal(status) : false;
    },

    async markRunning(taskId, opts) {
      // 只在 queued 时置 running：重复投递的第二个消费者会拿到 0 行受影响，直接跳过。
      // allowTakeover 只在 redelivered（上一个 worker 崩了）时由调用方打开。
      // **verifying 也要能接管**：worker 可能在验收阶段被 kill -9，任务停在 verifying；
      // 重投消息如果不能接管就会被当成「别人接手了」ack 掉，任务永远卡在 verifying
      // （本地压测 kill worker 复现）。接管后从这一轮开头重做（CONTRACTS §3）。
      // attempt（issue #26）：把这条消息的 attempt 写回库里，任务跑了几次一眼能看出来。
      // 用 GREATEST 不让它回退：崩溃重投时消息里的 attempt 可能比库里的小（那是同一轮重做，不是新一轮）。
      // bumpOnTakeover（2026-12-06）：重投接管时 +1，见 Db.markRunning 的说明。
      // SQL 与参数都走导出的纯函数：顺序只在一处定义（禁止在这里再拼一套，
      // 否则「SQL 加了 ? 但忘了加参数」这类错位又会复发）。
      const [res] = await pool.query<mysql.ResultSetHeader>(
        markRunningSql(opts),
        markRunningParams(taskId, opts),
      );
      return res.affectedRows === 1;
    },

    async heartbeat(taskId) {
      // 只刷 running 的行：已终态 / 被取消的不应该再有心跳。
      // 失败不抛（这里有调用方的 catch 兜，但多一层也无害：心跳挂掉不该毁任务）。
      await pool.query(`UPDATE tasks SET heartbeat_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND status IN ('running','verifying')`, [
        taskId,
      ]);
    },

    async isHeartbeatFresh(taskId, staleMs) {
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        // TIMESTAMPDIFF 算毫秒差；heartbeat_at 为 NULL 时结果是 NULL，IFNULL 当「不新鲜」（允许接管）
        'SELECT IFNULL(TIMESTAMPDIFF(MICROSECOND, heartbeat_at, CURRENT_TIMESTAMP(3)), 999999999) AS gap_us FROM tasks WHERE id = ?',
        [taskId],
      );
      const gap = (rows[0] as { gap_us?: number } | undefined)?.gap_us;
      if (typeof gap !== 'number') return false; // 查不到行：按「不新鲜」（允许接管，行为同前）
      return gap < Math.round(staleMs) * 1000;
    },

    async markVerifying(taskId) {
      await pool.query(`UPDATE tasks SET status = 'verifying' WHERE id = ? AND status = 'running'`, [taskId]);
    },

    async requeueTask(taskId) {
      await pool.query(`UPDATE tasks SET status = 'queued', started_at = NULL WHERE id = ? AND status NOT IN (${terminalList})`, [
        taskId,
      ]);
    },

    async finishTask(opts) {
      // handoff 只在传了的时候写：没触发压缩的任务不能把上一轮留下的摘要清掉
      // （同一行不会被两个任务共用，但语义上「没写」和「写空」要能区分）。
      const handoffClause = opts.handoff !== undefined ? ', handoff = ?' : '';
      // issue #110：四项实测占用只在传了 sandboxUsage 时写。值本身可以是 null（读不到），
      // 那也要写进去 —— null 表示「这次没采到」，与「没传这个对象」不同。
      const usageClause = opts.sandboxUsage
        ? ', sandbox_cpu_ms = ?, sandbox_verify_cpu_ms = ?, sandbox_mem_peak_bytes = ?, sandbox_wall_ms = ?'
        : '';
      const params: unknown[] = [
        opts.status,
        opts.url ?? null,
        opts.error ?? null,
        opts.tokensIn ?? 0,
        opts.tokensOut ?? 0,
      ];
      if (opts.handoff !== undefined) params.push(opts.handoff ?? null);
      if (opts.sandboxUsage) {
        const u = opts.sandboxUsage;
        params.push(u.agentCpuMs, u.verifyCpuMs, u.memPeakBytes, u.wallMs);
      }
      params.push(opts.taskId);
      await pool.query(
        `UPDATE tasks
            SET status = ?, url = ?, error = ?, finished_at = CURRENT_TIMESTAMP(3),
                tokens_in = GREATEST(tokens_in, ?), tokens_out = GREATEST(tokens_out, ?)${handoffClause}${usageClause}
          WHERE id = ? AND status NOT IN (${terminalList})`,
        params,
      );
    },

    async previousHandoff({ conversationId, beforeTaskId }) {
      // 「本任务之前」用 created_at 比较（同毫秒的任务用 id 兜底：ULID 可按时间排序）。
      // 只认终态且 handoff 非空的：上一轮如果挂了/被取消、也没触发压缩，就没有可带的东西。
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT t.handoff FROM tasks t
           JOIN tasks me ON me.id = ?
          WHERE t.conversation_id = ?
            AND t.id <> me.id
            AND t.status IN (${terminalList})
            AND t.handoff IS NOT NULL AND t.handoff <> ''
            AND EXISTS (SELECT 1 FROM messages m WHERE m.task_id = t.id)
            AND (t.created_at < me.created_at OR (t.created_at = me.created_at AND t.id < me.id))
          ORDER BY t.created_at DESC, t.id DESC
          LIMIT 1`,
        [beforeTaskId, conversationId],
      );
      const row = rows[0] as { handoff?: string | null } | undefined;
      return row?.handoff ?? null;
    },

    async listTaskUploads(taskId) {
      const [taskRows] = await pool.query<mysql.RowDataPacket[]>('SELECT conversation_id, user_id, created_at FROM tasks WHERE id = ?', [taskId]);
      const task = taskRows[0] as { conversation_id?: string; user_id?: number; created_at?: Date } | undefined;
      if (!task?.conversation_id) return [];
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT content FROM messages
          WHERE conversation_id = ? AND created_at <= ?
            AND JSON_UNQUOTE(JSON_EXTRACT(content, '$.type')) = 'uploads'
          ORDER BY id DESC LIMIT 50`,
        [task.conversation_id, task.created_at ?? new Date()],
      );
      const ids: string[] = [];
      for (const row of rows) {
        let content: unknown = (row as { content: unknown }).content;
        if (typeof content === 'string') {
          try { content = JSON.parse(content); } catch { continue; }
        }
        const list = (content as { uploadIds?: unknown } | null)?.uploadIds;
        if (Array.isArray(list)) for (const id of list) if (typeof id === 'string' && !ids.includes(id)) ids.push(id);
      }
      if (!ids.length) return [];
      const [uploads] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT id, name, size, content_type, object_key FROM uploads WHERE user_id = ? AND id IN (${ids.map(() => '?').join(', ')})`,
        [task.user_id, ...ids],
      );
      const byId = new Map(uploads.map((u) => [String(u.id), u]));
      return ids.flatMap((id) => {
        const u = byId.get(id);
        return u ? [{ id, name: String(u.name), size: Number(u.size), contentType: String(u.content_type), objectKey: String(u.object_key) }] : [];
      });
    },

    async getHistory(taskId) {
      const [taskRows] = await pool.query<mysql.RowDataPacket[]>('SELECT conversation_id, created_at FROM tasks WHERE id = ?', [taskId]);
      const task = taskRows[0] as { conversation_id?: string; created_at?: Date } | undefined;
      if (!task?.conversation_id) return [];
      // 只取本任务之前（含）的消息：之后的对话不能带进这一轮。
      // 取**最近**的 HISTORY_LIMIT 条再按时间正序：原来 ORDER BY id ASC LIMIT 200 取到的是最早的 200 条，
      // 长会话里最新的对话（恰恰是这次任务的上下文）反而被丢掉。
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT role, content FROM (
           SELECT id, role, content FROM messages
            WHERE conversation_id = ? AND created_at <= ?
            ORDER BY id DESC
            LIMIT ${HISTORY_LIMIT}
         ) AS recent
         ORDER BY id ASC`,
        [task.conversation_id, task.created_at ?? new Date()],
      );
      return rows.map((r) => {
        const row = r as { role: 'user' | 'assistant' | 'tool' | 'system'; content: string };
        let content: unknown = row.content;
        try {
          content = JSON.parse(row.content);
        } catch {
          /* 保持原样 */
        }
        return { role: row.role, content };
      });
    },

    async insertMessage(opts) {
      await pool.query('INSERT INTO messages (conversation_id, task_id, role, content) VALUES (?, ?, ?, ?)', [
        opts.conversationId,
        opts.taskId,
        opts.role,
        JSON.stringify(opts.content),
      ]);
    },

    async insertArtifact(opts) {
      await pool.query(
        'INSERT INTO artifacts (task_id, kind, bucket, object_key, size, content_type) VALUES (?, ?, ?, ?, ?, ?)',
        [opts.taskId, opts.kind, opts.bucket, opts.objectKey, opts.size, opts.contentType ?? null],
      );
    },

    async touchConversation(conversationId) {
      await pool.query('UPDATE conversations SET updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [conversationId]);
    },

    async getUserProfileInputs(opts) {
      const [gateRows] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT u.memory_enabled, c.incognito
           FROM users u JOIN conversations c ON c.user_id = u.id
          WHERE u.id = ? AND c.id = ? AND c.deleted_at IS NULL`,
        [opts.userId, opts.conversationId],
      );
      const gate = gateRows[0] as { memory_enabled: number; incognito: number } | undefined;
      // 无痕会话 / 用户关了记忆 / 查不到：都不注入（issue #82）
      if (!gate || Number(gate.memory_enabled) !== 1 || Number(gate.incognito) === 1) return null;
      const [memories] = await pool.query<mysql.RowDataPacket[]>(
        'SELECT topic, content FROM user_memories WHERE user_id = ? ORDER BY updated_at DESC, id DESC',
        [opts.userId],
      );
      const [types] = await pool.query<mysql.RowDataPacket[]>(
        'SELECT type, COUNT(*) AS count FROM tasks WHERE user_id = ? GROUP BY type ORDER BY count DESC LIMIT 3',
        [opts.userId],
      );
      const [recent] = await pool.query<mysql.RowDataPacket[]>(
        'SELECT prompt FROM tasks WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 3',
        [opts.userId],
      );
      return {
        memories: memories.map((r) => ({ topic: String(r.topic), content: String(r.content) })),
        topTypes: types.map((r) => ({ type: String(r.type), count: Number(r.count) })),
        recentTasks: recent.map((r) => String(r.prompt ?? '')),
      };
    },

    async insertTaskOp(op) {
      // 统计表：失败由调用方（createOpsRecorder）吞成 warn，这里只管写
      await pool.query(
        `INSERT INTO task_ops
           (task_id, kind, cpu_ms, mem_peak_bytes, mem_start_peak_bytes, mem_delta_bytes,
            wall_ms, ok, detail, token_wait_ms, token_degraded, oom_killed, oom_count, drain)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          op.taskId,
          op.kind,
          op.cpuMs,
          op.memPeakBytes,
          // 迁移 013：基线 + 增量。undefined（老调用方）= 没采到，写 NULL
          op.memStartPeakBytes ?? null,
          op.memDeltaBytes ?? null,
          op.wallMs,
          op.ok ? 1 : 0,
          op.detail,
          // null 表示「不适用」（开关关闭 / 该 kind 不占令牌）；0 会被真的写成 0
          op.tokenWaitMs ?? null,
          op.tokenDegraded ? 1 : 0,
          // issue #141：oomKilled 三态 —— true→1 / false→0 / undefined 或 null→NULL（读不到）
          op.oomKilled === true ? 1 : op.oomKilled === false ? 0 : null,
          op.oomCount ?? null,
          op.drain ?? null,
        ],
      );
    },

    async getAlertTaskStats(sinceMinutes) {
      // 窗口参数来自常量；仍然夹成正整数后再拼进 INTERVAL（MySQL 的 INTERVAL ? 在部分版本上不稳）。
      const minutes = Number.isFinite(sinceMinutes) ? Math.max(1, Math.trunc(sinceMinutes)) : 30;
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT
           COALESCE(SUM(status = 'failed'), 0) AS failed,
           COALESCE(SUM(status = 'done'), 0) AS done
         FROM tasks
         WHERE status IN ('failed', 'done')
           AND finished_at >= DATE_SUB(NOW(3), INTERVAL ${minutes} MINUTE)`,
      );
      const row = rows[0] as { failed?: number | string; done?: number | string } | undefined;
      return { failed: Number(row?.failed ?? 0), done: Number(row?.done ?? 0) };
    },

    async getStaleQueuedTasks(olderThanMinutes) {
      const minutes = Number.isFinite(olderThanMinutes) ? Math.max(1, Math.trunc(olderThanMinutes)) : 20;
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT type, COUNT(*) AS count,
                TIMESTAMPDIFF(SECOND, MIN(updated_at), NOW(3)) / 60 AS oldest_minutes
           FROM tasks
          WHERE status = 'queued'
            AND updated_at <= DATE_SUB(NOW(3), INTERVAL ${minutes} MINUTE)
          GROUP BY type
          ORDER BY count DESC, type`,
      );
      return rows.map((row) => ({
        type: String(row.type),
        count: Number(row.count ?? 0),
        oldestMinutes: Number(row.oldest_minutes ?? 0),
      }));
    },

    async ping() {
      await pool.query('SELECT 1');
    },

    async getUserDailyTokenBudget(userId) {
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        'SELECT daily_token_budget FROM users WHERE id = ?',
        [userId],
      );
      const value = (rows[0] as { daily_token_budget?: number | string | null } | undefined)?.daily_token_budget;
      if (value === null || value === undefined) return null;
      const limit = Number(value);
      return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
    },

    async close() {
      await pool.end();
    },
  };
}
