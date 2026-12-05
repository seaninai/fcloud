import type { TaskStatus } from '@fcloud/shared';

/**
 * 任务状态胶囊（issue #34 要求全站统一）：
 * - done       → 通过绿（jade）
 * - failed     → 红（danger）
 * - running / verifying → 金（gold）
 * - queued / canceled   → 中性（muted）
 *
 * 配色类定义在 theme.css（.pill-*），这里只做映射，避免每个页面各写一遍。
 */
const TONE: Record<TaskStatus, string> = {
  queued: 'pill-muted',
  running: 'pill-gold',
  verifying: 'pill-gold',
  done: 'pill-jade',
  failed: 'pill-danger',
  canceled: 'pill-muted',
};

export const STATUS_LABELS: Record<TaskStatus, string> = {
  queued: '排队中',
  running: '运行中',
  verifying: '验收中',
  done: '已完成',
  failed: '失败',
  canceled: '已取消',
};

export function StatusPill({ status }: { status: TaskStatus }): React.JSX.Element {
  return <span className={`pill ${TONE[status]}`}>{STATUS_LABELS[status]}</span>;
}

/** 邀请码是否可用（可用 = 绿，不可用 = 中性）。 */
export function UsablePill({ usable }: { usable: boolean }): React.JSX.Element {
  return <span className={`pill ${usable ? 'pill-jade' : 'pill-muted'}`}>{usable ? '可用' : '不可用'}</span>;
}
