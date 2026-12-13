import type { TaskStatus } from '@fcloud/shared';
import { useI18n, type MessageKey } from '../i18n.js';

/**
 * 任务状态胶囊（issue #34 要求全站统一）：
 * - done       → 通过绿（jade）
 * - failed     → 红（danger）
 * - running / verifying → 金（gold）
 * - queued / canceled   → 中性（muted）
 *
 * 配色类定义在 theme.css（.pill-*），这里只做映射，避免每个页面各写一遍。
 * 文案走 i18n：没有 I18nProvider 时 useI18n 默认中文（与既有单测一致）。
 */
const TONE: Record<TaskStatus, string> = {
  queued: 'pill-muted',
  running: 'pill-gold',
  verifying: 'pill-gold',
  done: 'pill-jade',
  failed: 'pill-danger',
  canceled: 'pill-muted',
};

const LABEL_KEYS: Record<TaskStatus, MessageKey> = {
  queued: 'admin.status.queued',
  running: 'admin.status.running',
  verifying: 'admin.status.verifying',
  done: 'admin.status.done',
  failed: 'admin.status.failed',
  canceled: 'admin.status.canceled',
};

export function StatusPill({ status }: { status: TaskStatus }): React.JSX.Element {
  const { t } = useI18n();
  return <span className={`pill ${TONE[status]}`}>{t(LABEL_KEYS[status])}</span>;
}

/** 邀请码是否可用（可用 = 绿，不可用 = 中性）。 */
export function UsablePill({ usable }: { usable: boolean }): React.JSX.Element {
  const { t } = useI18n();
  return (
    <span className={`pill ${usable ? 'pill-jade' : 'pill-muted'}`}>
      {t(usable ? 'admin.status.usable' : 'admin.status.unusable')}
    </span>
  );
}
