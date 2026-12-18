// 单个任务的评测指标（只读，`GET /api/tasks/:id/metrics`）。
//
// 为什么需要这个接口：agent 评测脚本（scripts/eval/run.mjs）要对比「改工具 / 改提示词之前与之后」，
// 需要每个任务的**轮数、工具调用次数、token、耗时、验收结果**。前四项里：
//   - token / 耗时 / 状态：`tasks` 表已有，走 `GET /api/tasks/:id` 就能拿；
//   - 轮数 / 工具调用次数：只存在于 worker 的内存（`RunAgentResult.turns`）和 Redis 进度日志里，
//     `tasks` 表没有这两列，所以从 `progress-log:<taskId>` 读出来（不新增表 / 迁移）。
//
// 安全：
//   - 必须登录（`requireUser`）；
//   - 只能看**自己**的任务：先 `findOwnedTask(mysql, userId, id)`，别人的 id 一律 404
//     （不是 403，避免暴露「这个 id 存在」）；
//   - 只读：不写库、不写 Redis，不返回任务提示词之外的任何人的数据。
//
// 口径说明（与脚本 / 文档对齐）：
//   - `turns` = 进度日志里 `step` 标题「第 N 轮：思考中」的最大 N。worker 每轮开头都会发这条
//     （`worker/src/agent/loop.ts`），所以它等于 agent 实际跑了几轮模型调用。
//     没有这条事件时（比如任务在建沙箱阶段就失败）返回 0。
//   - `toolCalls` = `kind: 'tool'` 的事件条数。**注意进度日志只保留最近 500 条**
//     （`LIMITS.progressLogMax`，LTRIM -500 -1，TTL 1 天）：超长任务里这个数是**下限**，
//     此时 `truncated` 为 true。要拿到精确值得让 worker 落库（那是另一个改动，这里不做）。
//   - `verify` 取自 `task_result` 消息里的 `checks` / `screenshots`（worker 的 FinalCheck 结果）。
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { LIMITS, REDIS_KEYS } from '@fcloud/shared';
import type { Task, VerifyCheck } from '@fcloud/shared';
import { authenticatedUser, createAuthHooks } from './auth.js';
import { HttpError } from './http-error.js';
import { findOwnedTask } from './task-data.js';

/** 进度事件里「第 N 轮：思考中」的标题前缀（worker 的固定文案）。 */
const TURN_TITLE = /^第\s*(\d+)\s*轮：思考中$/;

export interface TaskTurnStats {
  /** agent 跑过的轮数（模型调用次数）；0 = 还没开始或没读到。 */
  turns: number;
  /** `kind: 'tool'` 的进度事件条数。 */
  toolCalls: number;
  /** 实际读到的进度事件条数。 */
  sampledEvents: number;
  /** 进度日志读满上限 → 更早的事件已被 LTRIM 裁掉，`toolCalls` 只是下限。 */
  truncated: boolean;
}

export interface TaskVerifyResult {
  /** `task_result` 消息里带的 status（done / failed / canceled）；没有消息时 null。 */
  status: 'done' | 'failed' | 'canceled' | null;
  /** `task_result` 消息里的摘要文本；没有时 null。 */
  summary: string | null;
  /** FinalCheck 的逐项结果（原样转出）。 */
  checks: VerifyCheck[];
  /** 桌面 / 手机截图 URL。 */
  screenshots: string[];
  /** 全部 check 都通过；没有 check 时 null（「没验」不等于「验过了」）。 */
  verified: boolean | null;
}

export interface TaskMetrics {
  taskId: string;
  status: Task['status'];
  type: Task['type'];
  attempt: number;
  tokensIn: number;
  tokensOut: number;
  /** 从 started_at 到 finished_at（未结束时算到现在）。没有 started_at 时 null。 */
  durationMs: number | null;
  /** 任务是否已到终态（false 时 durationMs 是「到目前为止」）。 */
  finished: boolean;
  turns: number;
  toolCalls: number;
  sampledEvents: number;
  truncated: boolean;
  verify: TaskVerifyResult;
}

/**
 * 从进度日志的原始字符串里数轮数与工具调用（**纯函数**，单测直接覆盖）。
 *
 * 解析失败的条目（被别的版本写坏、或不是本任务的）一律跳过：这是只读统计，
 * 不该因为一条脏数据让接口 500。
 */
export function parseTurnStats(lines: readonly string[], taskId: string): TaskTurnStats {
  let turns = 0;
  let toolCalls = 0;
  let sampled = 0;
  for (const line of lines) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object') continue;
    const frame = event as { taskId?: unknown; kind?: unknown; data?: unknown };
    // 只认本任务的事件：progress-log 的键本来就是 taskId，这里再校验一次防串流。
    if (frame.taskId !== taskId || typeof frame.kind !== 'string') continue;
    sampled += 1;
    if (frame.kind === 'tool') {
      toolCalls += 1;
      continue;
    }
    if (frame.kind !== 'step') continue;
    const title = (frame.data as { title?: unknown } | null)?.title;
    if (typeof title !== 'string') continue;
    const match = TURN_TITLE.exec(title.trim());
    if (match?.[1]) turns = Math.max(turns, Number(match[1]));
  }
  return {
    turns,
    toolCalls,
    sampledEvents: sampled,
    // 读满了上限说明前面被裁过：条数只多不少（≥ 真实值），当成下限用。
    truncated: lines.length >= LIMITS.progressLogMax,
  };
}

/** 从消息内容里提取验收结果（**纯函数**）。不是 task_result 就返回 null。 */
export function readTaskResult(content: unknown): { status: 'done' | 'failed' | 'canceled'; summary: string | null; checks: VerifyCheck[]; screenshots: string[] } | null {
  if (!content || typeof content !== 'object') return null;
  const value = content as { type?: unknown; status?: unknown; summary?: unknown; checks?: unknown; screenshots?: unknown };
  if (value.type !== 'task_result') return null;
  if (value.status !== 'done' && value.status !== 'failed' && value.status !== 'canceled') return null;
  const summary = typeof value.summary === 'string' && value.summary.trim() !== '' ? value.summary : null;
  const checks: VerifyCheck[] = Array.isArray(value.checks)
    ? value.checks.flatMap((item) => {
      const check = item as { name?: unknown; ok?: unknown; detail?: unknown };
      if (typeof check?.name !== 'string' || typeof check.ok !== 'boolean') return [];
      return [{ name: check.name, ok: check.ok, ...(typeof check.detail === 'string' ? { detail: check.detail } : {}) }];
    })
    : [];
  const screenshots = Array.isArray(value.screenshots)
    ? value.screenshots.filter((url): url is string => typeof url === 'string')
    : [];
  return { status: value.status, summary, checks, screenshots };
}

/** 汇总验收结果：`verified` 只在有 check 时才有意义（没有 check 记 null）。 */
export function summarizeVerify(result: { status: 'done' | 'failed' | 'canceled'; summary: string | null; checks: VerifyCheck[]; screenshots: string[] } | null): TaskVerifyResult {
  if (!result) return { status: null, summary: null, checks: [], screenshots: [], verified: null };
  return {
    status: result.status,
    summary: result.summary,
    checks: result.checks,
    screenshots: result.screenshots,
    verified: result.checks.length === 0 ? null : result.checks.every((check) => check.ok),
  };
}

/**
 * 把任务行 + 进度日志 + 消息拼成对外形状（**纯函数**）。
 * `now` 可注入：未结束任务的耗时要可复现地算出来，测试不能用真实时钟。
 */
export function buildTaskMetrics(opts: {
  task: Task;
  lines: readonly string[];
  resultContent: unknown;
  now?: number;
}): TaskMetrics {
  const { task, lines, resultContent } = opts;
  const now = opts.now ?? Date.now();
  const stats = parseTurnStats(lines, task.id);
  const finished = task.status === 'done' || task.status === 'failed' || task.status === 'canceled';
  const startedAt = task.startedAt ? Date.parse(task.startedAt) : Number.NaN;
  const finishedAt = task.finishedAt ? Date.parse(task.finishedAt) : Number.NaN;
  const durationMs = Number.isNaN(startedAt)
    ? null
    : Math.max(0, (finished && !Number.isNaN(finishedAt) ? finishedAt : now) - startedAt);
  return {
    taskId: task.id,
    status: task.status,
    type: task.type,
    attempt: task.attempt,
    tokensIn: task.tokensIn,
    tokensOut: task.tokensOut,
    durationMs,
    finished,
    turns: stats.turns,
    toolCalls: stats.toolCalls,
    sampledEvents: stats.sampledEvents,
    truncated: stats.truncated,
    verify: summarizeVerify(readTaskResult(resultContent)),
  };
}

interface AssistantMessageRow extends RowDataPacket {
  content: string | MessageContentLike;
}

/** mysql2 对 JSON 列有时返回对象、有时返回字符串（取决于版本 / 驱动选项），两种都认。 */
type MessageContentLike = { type?: unknown; status?: unknown };

function readJsonColumn(value: string | MessageContentLike): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export interface TaskMetricsRoutesOptions {
  mysql: Pool;
  redis: Redis;
}

/**
 * 注册 `GET /api/tasks/:id/metrics`。
 *
 * 404 的条件有两个：id 形状不对（`isResourceId`）、或任务不属于当前用户 —— 都用同一句
 * 「任务不存在」，不暴露 id 是否存在。
 */
export function registerTaskMetricsRoutes(app: FastifyInstance, options: TaskMetricsRoutesOptions): void {
  const { mysql, redis } = options;
  const { requireUser } = createAuthHooks(options);

  app.get<{ Params: { id: string } }>('/api/tasks/:id/metrics', { preHandler: requireUser }, async (request) => {
    const userId = authenticatedUser(request).id;
    const task = await findOwnedTask(mysql, userId, request.params.id);
    if (!task) throw new HttpError(404, 'NOT_FOUND', '任务不存在');

    // 只有**自己**的任务：上面 findOwnedTask 已经带了 user_id 条件，这里两条读都不再按会话过滤。
    const [lines, messages] = await Promise.all([
      redis.lrange(REDIS_KEYS.progressLog(task.id), 0, -1),
      mysql.execute<AssistantMessageRow[]>(
        `SELECT content FROM messages
          WHERE task_id = ? AND role = 'assistant'
          ORDER BY id DESC LIMIT 5`,
        [task.id],
      ).then(([rows]) => rows),
    ]);

    // 取最近的一条 task_result：重试过的任务可能有多条，最后一条才是最终结论。
    const finalResult = messages
      .map((row) => readJsonColumn(row.content))
      .find((content) => (content as { type?: unknown } | null)?.type === 'task_result');

    return { metrics: buildTaskMetrics({ task, lines, resultContent: finalResult }) };
  });
}
