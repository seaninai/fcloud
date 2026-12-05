import type { Task } from '@fcloud/shared';
import type { Pool, RowDataPacket } from 'mysql2/promise';

export const taskColumns = `id, conversation_id, type, status, prompt, url, error, attempt,
  tokens_in, tokens_out, sandbox_cpu_ms, sandbox_verify_cpu_ms, sandbox_mem_peak_bytes, sandbox_wall_ms,
  created_at, started_at, finished_at`;

export interface TaskRow extends RowDataPacket {
  id: string;
  conversation_id: string;
  type: Task['type'];
  status: Task['status'];
  prompt: string;
  url: string | null;
  error: string | null;
  attempt: number;
  tokens_in: number;
  tokens_out: number;
  /** issue #110：沙箱实测占用（老数据 / 读不到时是 null）。 */
  sandbox_cpu_ms: number | null;
  sandbox_verify_cpu_ms: number | null;
  sandbox_mem_peak_bytes: number | null;
  sandbox_wall_ms: number | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

export function isResourceId(id: string): boolean {
  return /^[0-7][0-9a-hjkmnp-tv-z]{25}$/.test(id);
}

export function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    type: row.type,
    status: row.status,
    prompt: row.prompt,
    url: row.url,
    error: row.error,
    attempt: row.attempt,
    tokensIn: row.tokens_in,
    tokensOut: row.tokens_out,
    // issue #110：实测占用。老任务 / 读不到 cgroup 时为 null（与 0 不同）。
    sandboxCpuMs: row.sandbox_cpu_ms === null || row.sandbox_cpu_ms === undefined ? null : Number(row.sandbox_cpu_ms),
    sandboxVerifyCpuMs: row.sandbox_verify_cpu_ms === null || row.sandbox_verify_cpu_ms === undefined ? null : Number(row.sandbox_verify_cpu_ms),
    sandboxMemPeakBytes: row.sandbox_mem_peak_bytes === null || row.sandbox_mem_peak_bytes === undefined ? null : Number(row.sandbox_mem_peak_bytes),
    sandboxWallMs: row.sandbox_wall_ms === null || row.sandbox_wall_ms === undefined ? null : Number(row.sandbox_wall_ms),
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null,
    finishedAt: row.finished_at?.toISOString() ?? null,
  };
}

export async function findOwnedTask(mysql: Pool, userId: number, taskId: string): Promise<Task | undefined> {
  if (!isResourceId(taskId)) return;
  const [rows] = await mysql.execute<TaskRow[]>(`SELECT ${taskColumns} FROM tasks WHERE id = ? AND user_id = ?`, [taskId, userId]);
  return rows[0] && toTask(rows[0]);
}
