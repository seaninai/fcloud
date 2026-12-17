// 3.15.10 侧栏状态点：每个会话一个点。
//   金色呼吸点 —— 正在工作（任何会话，不用切过去才看得到）；
//   绿点 —— 做完了、你还没点开看过；
//   红点 —— 出问题中断了、你还没点开看过。
// 「看过」按任务 id 记在浏览器本地：点开会话就算看过，点就消失；下一个任务结束又会亮。
import type { Conversation } from '@fcloud/shared';

export type SessionDot = 'running' | 'done' | 'failed';

const STORAGE_KEY = 'fcloud.seenTasks';

/** 读本地「看过的结局」：会话 id → 任务 id。读不到返回 null（区分「从没存过」）。 */
export function readSeen(): Record<string, string> | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' ? (value as Record<string, string>) : {};
  } catch {
    return null;
  }
}

export function writeSeen(seen: Record<string, string>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(seen));
  } catch {
    /* 隐私模式等存不了：点只是提示，不影响使用 */
  }
}

/** 某个会话现在该显示什么点（不显示为 null）。 */
export function sessionDot(
  conversation: Conversation,
  opts: { runningId: string | null; selectedId: string | null; seen: Record<string, string> },
): SessionDot | null {
  if (opts.runningId === conversation.id) return 'running';
  const activity = conversation.activity;
  if (!activity) return null;
  if (activity.state === 'running') return 'running';
  // 正在看的会话：结局就在眼前，不需要点
  if (conversation.id === opts.selectedId) return null;
  if (!activity.taskId || opts.seen[conversation.id] === activity.taskId) return null;
  return activity.state;
}

/** 把这些会话当前的结局都记为「看过」（第一次使用时用：历史会话不该一片绿）。 */
export function markAllFinishedSeen(conversations: Conversation[], seen: Record<string, string>): Record<string, string> {
  const next = { ...seen };
  for (const c of conversations) {
    const a = c.activity;
    if (a && a.state !== 'running' && a.taskId) next[c.id] = a.taskId;
  }
  return next;
}

/** 有没有会话在跑（决定要不要定时刷新列表里的状态）。 */
export function anyRunning(conversations: Conversation[] | null, runningId: string | null): boolean {
  return runningId !== null || Boolean(conversations?.some((c) => c.activity?.state === 'running'));
}

/** 只把新列表里的 activity 合并进当前列表（不动标题、顺序、刚新建的会话等本地状态）。 */
export function mergeActivity(current: Conversation[], fresh: Conversation[]): Conversation[] {
  const byId = new Map(fresh.map((c) => [c.id, c.activity ?? null]));
  let changed = false;
  const next = current.map((c) => {
    if (!byId.has(c.id)) return c;
    const activity = byId.get(c.id) ?? null;
    const prev = c.activity ?? null;
    if (prev?.state === activity?.state && prev?.taskId === activity?.taskId) return c;
    changed = true;
    return { ...c, activity };
  });
  return changed ? next : current;
}
