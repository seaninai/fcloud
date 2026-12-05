import { queueForType, TASK_TYPES } from '@fcloud/shared';
import type { Task, TaskType } from '@fcloud/shared';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { authenticatedUser, createAuthHooks } from './auth.js';
import { HttpError } from './http-error.js';
import { findOwnedTask } from './task-data.js';

/** 用来估算等待时间的最近完成任务数（issue #84）。 */
export const ETA_SAMPLE_SIZE = 20;

export interface QueuePosition {
  /** 前面还有几个排队任务；不在排队（已开始或已结束）时为 null。 */
  position: number | null;
  /** 预计还要等多少分钟；没有样本或不在排队时为 null。 */
  etaMinutes: number | null;
}

/** 和本任务走同一个 RabbitMQ 队列的任务类型（video 走 render，其余走 tasks）。 */
export function sameQueueTypes(type: TaskType): TaskType[] {
  const queue = queueForType(type);
  return TASK_TYPES.filter((t) => queueForType(t) === queue);
}

/**
 * 预计等待 = 前面的任务数 × 最近完成任务的平均运行时长。
 * 前面没人时仍给出本任务自己大致开始的时间：0 分钟没有意义，返回 null。
 */
export function estimateWaitMinutes(position: number, avgRunSeconds: number | null): number | null {
  if (position <= 0 || avgRunSeconds === null || !Number.isFinite(avgRunSeconds) || avgRunSeconds <= 0) return null;
  return Math.max(1, Math.round((position * avgRunSeconds) / 60));
}

interface CountRow extends RowDataPacket { ahead: number }
interface AvgRow extends RowDataPacket { avg_seconds: number | string | null; samples: number }

export async function queuePositionFor(mysql: Pool, task: Pick<Task, 'id' | 'type' | 'status' | 'createdAt'>): Promise<QueuePosition> {
  if (task.status !== 'queued') return { position: null, etaMinutes: null };
  const types = sameQueueTypes(task.type);
  const marks = types.map(() => '?').join(', ');
  // 只返回数字，不暴露别人任务的任何内容。created_at 相同时按 id 排（ULID 单调）。
  const [counts] = await mysql.execute<CountRow[]>(
    `SELECT COUNT(*) AS ahead FROM tasks
     WHERE status = 'queued' AND type IN (${marks})
       AND (created_at < ? OR (created_at = ? AND id < ?))`,
    [...types, new Date(task.createdAt), new Date(task.createdAt), task.id],
  );
  const position = Number(counts[0]?.ahead ?? 0);

  const [avgs] = await mysql.execute<AvgRow[]>(
    `SELECT AVG(TIMESTAMPDIFF(SECOND, started_at, finished_at)) AS avg_seconds, COUNT(*) AS samples FROM (
       SELECT started_at, finished_at FROM tasks
       WHERE status = 'done' AND type IN (${marks}) AND started_at IS NOT NULL AND finished_at IS NOT NULL
       ORDER BY finished_at DESC LIMIT ${ETA_SAMPLE_SIZE}
     ) AS recent`,
    types,
  );
  const samples = Number(avgs[0]?.samples ?? 0);
  const avg = samples > 0 && avgs[0]?.avg_seconds !== null ? Number(avgs[0]?.avg_seconds) : null;
  return { position, etaMinutes: estimateWaitMinutes(position, avg) };
}

export function registerQueuePositionRoutes(app: FastifyInstance, options: { mysql: Pool; redis: Redis }): void {
  const { mysql } = options;
  const { requireUser } = createAuthHooks(options);
  app.get<{ Params: { id: string } }>('/api/tasks/:id/queue', { preHandler: requireUser }, async (request) => {
    const task = await findOwnedTask(mysql, authenticatedUser(request).id, request.params.id);
    if (!task) throw new HttpError(404, 'NOT_FOUND', '任务不存在');
    return queuePositionFor(mysql, task);
  });
}
