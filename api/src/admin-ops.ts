// 重活记录的查询与统计（issue #115 第 5 条）。
//
// 两个接口：
//   GET /api/admin/tasks/:id/ops   —— 某个任务的全部 ops（任务详情展开处用）
//   GET /api/admin/ops-stats       —— 近 7 天按 kind 汇总：次数 + CPU / 内存 / 耗时的平均值与 P90
//
// P90 的算法：在 JS 里排序后取「最近秩」（第 ceil(0.9*n) 个），
// 不依赖 MySQL 的 PERCENTILE_CONT / 窗口函数，避免版本差异；NULL 一律排除在统计之外
//（读不到的样本不该拉低均值）。样本量大时也只是几百行，拉回 worker 侧算完全可接受。
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createAuthHooks } from './auth.js';
import { HttpError } from './http-error.js';
import { isResourceId } from './task-data.js';

/** 统计窗口：近 7 天（issue 要求）。 */
export const OPS_STATS_DAYS = 7;

/** 与迁移 007 的 ENUM 一致。 */
export const OP_KINDS = ['verify_browser', 'verify_document', 'verify_video', 'render_video', 'exec_heavy'] as const;
export type OpKind = typeof OP_KINDS[number];

export interface TaskOpRow extends RowDataPacket {
  id: number;
  task_id: string;
  kind: OpKind;
  cpu_ms: number | string | null;
  mem_peak_bytes: number | string | null;
  wall_ms: number | string | null;
  ok: number;
  detail: string | null;
  created_at: Date;
  token_wait_ms: number | string | null;
  token_degraded: number | string;
}

/** 对外形状（web 直接用）。 */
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
  tokenWaitMs: number | null;
  /** 等超时、没拿到令牌就照常执行。 */
  tokenDegraded: boolean;
}

const numOrNull = (v: number | string | null | undefined): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function toTaskOp(row: TaskOpRow): TaskOp {
  return {
    id: Number(row.id),
    kind: row.kind,
    cpuMs: numOrNull(row.cpu_ms),
    memPeakBytes: numOrNull(row.mem_peak_bytes),
    wallMs: numOrNull(row.wall_ms),
    ok: Number(row.ok) === 1,
    detail: row.detail,
    createdAt: new Date(row.created_at).toISOString(),
    tokenWaitMs: numOrNull(row.token_wait_ms),
    tokenDegraded: Number(row.token_degraded) === 1,
  };
}

/** 一个 kind 的汇总（某个指标可能整组都读不到，那时 avg / p90 都是 null）。 */
export interface OpMetric {
  avg: number | null;
  p90: number | null;
}

export interface OpKindStats {
  kind: OpKind;
  /** 窗口内的次数（含样本里该指标读不到的）。 */
  count: number;
  /** 该指标有值的样本数（null 的样本不计入 avg / p90）。 */
  cpuSamples: number;
  memSamples: number;
  wallSamples: number;
  cpuMs: OpMetric;
  memPeakBytes: OpMetric;
  wallMs: OpMetric;
  /**
   * 拿令牌排队时间：avg / P90（毫秒）。
   *
   * `tokenWaitSamples` 是**有值**的条数 —— NULL（开关关闭 / 该 kind 不占令牌）不计入，
   * 但 `0`（申请了立刻就拿到）是有效样本，会拉低平均。
   */
  tokenWaitSamples: number;
  tokenWaitMs: OpMetric;
  /** 降级次数：等超时、没拿到令牌就照常执行的条数（不是 avg/p90）。 */
  tokenDegraded: number;
}

/**
 * 由一组数值算平均值与 P90（**纯函数，单测直接覆盖**）。
 *
 * P90 用「最近秩法」：排序后取第 ceil(0.9 * n) 个（1 起）。n=10 时取第 9 个。
 * 空数组 / 全是 null 时两个值都是 null（「没有样本」不等于 0）。
 */
export function summarizeSamples(values: Array<number | null>): OpMetric {
  const nums = values.filter((v): v is number => v !== null && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return { avg: null, p90: null };
  const sum = nums.reduce((acc, v) => acc + v, 0);
  const idx = Math.ceil(0.9 * nums.length) - 1;
  return {
    avg: Math.round((sum / nums.length) * 10) / 10,
    p90: nums[Math.max(0, Math.min(nums.length - 1, idx))]!,
  };
}

/** 一个 kind 的一行原始样本（只取统计用到的列）。 */
interface SampleRow extends RowDataPacket {
  kind: OpKind;
  cpu_ms: number | string | null;
  mem_peak_bytes: number | string | null;
  wall_ms: number | string | null;
  token_wait_ms: number | string | null;
  token_degraded: number | string;
}

/**
 * 把样本行按 kind 聚成汇总。**按全部 5 个 kind 输出**（没样本的 kind count=0），
 * 这样前端不用猜哪些 kind 存在，画表时列是固定的。
 */
export function summarizeOps(rows: SampleRow[]): OpKindStats[] {
  const byKind = new Map<OpKind, SampleRow[]>();
  for (const kind of OP_KINDS) byKind.set(kind, []);
  for (const row of rows) {
    // 未知 kind（理论不可能，DB 是 ENUM）直接忽略，不让统计挂掉
    byKind.get(row.kind)?.push(row);
  }
  return OP_KINDS.map((kind) => {
    const list = byKind.get(kind) ?? [];
    const cpu = list.map((r) => numOrNull(r.cpu_ms));
    const mem = list.map((r) => numOrNull(r.mem_peak_bytes));
    const wall = list.map((r) => numOrNull(r.wall_ms));
    // 令牌排队时间：NULL = 不适用（开关关闭 / 该 kind 不占令牌），不参与 avg / p90
    const tokenWait = list.map((r) => numOrNull(r.token_wait_ms));
    return {
      kind,
      count: list.length,
      cpuSamples: cpu.filter((v) => v !== null).length,
      memSamples: mem.filter((v) => v !== null).length,
      wallSamples: wall.filter((v) => v !== null).length,
      cpuMs: summarizeSamples(cpu),
      memPeakBytes: summarizeSamples(mem),
      wallMs: summarizeSamples(wall),
      tokenWaitSamples: tokenWait.filter((v) => v !== null).length,
      tokenWaitMs: summarizeSamples(tokenWait),
      // 降级是**次数**不是指标：该 kind 里 token_degraded = 1 的条数。
      // 不区分「开关关闭」（那时它一定是 0，本来也没降级可言）。
      tokenDegraded: list.filter((r) => Number(r.token_degraded) === 1).length,
    };
  });
}

interface OpsRoutesOptions {
  mysql: Pool;
  /** 鉴权钩子只用到 redis；与 admin-tasks 保持同样的类型。 */
  redis: Redis;
}

export function registerOpsRoutes(app: FastifyInstance, options: OpsRoutesOptions): void {
  const { mysql } = options;
  const { requireAdmin } = createAuthHooks(options);

  // 某个任务的全部 ops（任务详情展开处）
  app.get<{ Params: { id: string } }>('/api/admin/tasks/:id/ops', { preHandler: requireAdmin }, async (request) => {
    const id = request.params.id;
    if (!isResourceId(id)) throw new HttpError(400, 'BAD_REQUEST', '无效的任务 ID');
    const [rows] = await mysql.execute<TaskOpRow[]>(
      `SELECT id, task_id, kind, cpu_ms, mem_peak_bytes, wall_ms, ok, detail, created_at,
              token_wait_ms, token_degraded
         FROM task_ops WHERE task_id = ? ORDER BY id ASC`,
      [id],
    );
    return { ops: rows.map(toTaskOp) };
  });

  // 近 7 天按 kind 汇总
  app.get('/api/admin/ops-stats', { preHandler: requireAdmin }, async () => {
    const [rows] = await mysql.execute<SampleRow[]>(
      `SELECT kind, cpu_ms, mem_peak_bytes, wall_ms, token_wait_ms, token_degraded
         FROM task_ops
        WHERE created_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ${OPS_STATS_DAYS} DAY)`,
    );
    return {
      days: OPS_STATS_DAYS,
      /** 统计口径说明：NULL 不计入 avg / P90（读不到的样本不拉低均值）。 */
      kinds: summarizeOps(rows),
    };
  });
}
