// 助手回合（任务态回复）（#36 拆自 panels.tsx）。
import { memo, useMemo, useRef, useState } from 'react';
import { isTerminal, type ProgressEvent, type Task, type TaskStatus } from '@fcloud/shared';
import { ChevronDown } from 'lucide-react';
import { Elapsed, fmtDuration, statusName, taskTypeName } from './base.js';
import { buildEntries, EntryRow, TimelinePager, THINKING, CALLING, WRITING, shortError } from './timeline.js';
import { useMarkdown } from './chat-message.js';
import { ArtifactCard, FailedChecks, type Verification } from './artifact.js';
import { queueLabel, useQueuePosition } from '../queue-position.js';
import { planTimelineWindow } from '../timeline-window.js';
import { localizeServerText } from '../server-text.js';
import type { ProgressConnection } from '../progress.js';
import { useI18n } from '../../i18n.js';

// ---------- 助手回合 ----------
export interface TurnProps {
  task: Task;
  status: TaskStatus;
  url: string | null;
  events: ProgressEvent[];
  summary?: string;
  verification?: Verification;
  title: string;
  connection?: ProgressConnection;
  stopping: boolean;
  cancelError?: string;
  onPreview: (taskId: string, file?: string) => void;
  onReplay: (taskId: string) => void;
}

export const AssistantTurn = memo(function AssistantTurn(props: TurnProps): React.JSX.Element {
  const { task, status, url, events, summary, verification, title, connection, stopping, cancelError, onPreview, onReplay } = props;
  const { lang, t } = useI18n();
  const active = !isTerminal(status);
  const entries = useMemo(() => buildEntries(events, lang), [events, lang]);
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<number | null>(null);
  const window = useMemo(() => planTimelineWindow(entries.length, page), [entries.length, page]);
  const visibleEntries = entries.slice(window.start, window.end);
  // 首次渲染时已有的行不播放入场动画（只有新来的行才淡入）
  const initialCount = useRef(entries.length);
  const html = useMarkdown(summary ?? '');
  const started = Date.parse(task.createdAt); // 3.16：实时计时也从提交算起，重试时不归零
  // 3.16：从提交算到结束。以前用 started_at，而每次重试都会重置它，重试过的任务只显示最后一次的时长。
  const worked = task.finishedAt ? Date.parse(task.finishedAt) - Date.parse(task.createdAt) : NaN;
  const lastStep = [...events].reverse().find((event) => event.kind === 'step' || event.kind === 'tool');
  // 和桌面端一样，状态行只用真实事件：Thinking / Calling X；没有事件时 Working
  const queueInfo = useQueuePosition(task.id, status === 'queued');
  const activity = status === 'queued' ? queueLabel(queueInfo, lang) : status === 'verifying' ? t('timeline.activityVerify')
    : lastStep?.kind === 'step' ? (THINKING.test(lastStep.data.title) ? 'Thinking…'
      : CALLING.test(lastStep.data.title) ? t('timeline.calling', { name: lastStep.data.title.replace(CALLING, '') })
      : WRITING.test(lastStep.data.title) ? t('timeline.writing', { name: lastStep.data.title.replace(WRITING, '') }) : localizeServerText(lastStep.data.title, lang))
    : t('timeline.working');
  const failure = status === 'failed' ? task.error ?? [...events].reverse().find((e) => e.kind === 'error')?.data.message : undefined;

  return (
    <section className={`wb-a ${status === 'failed' ? 'failed' : status === 'canceled' ? 'canceled' : ''}`} aria-label={t('task.progressAria', { type: taskTypeName(task.type, lang) })}>
      <span role="status" className="sr-only" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
        {statusName(status, lang)}
      </span>
      {!active && (
        <button
          type="button" className="wb-worked" aria-expanded={open}
          onClick={() => {
            const next = !open;
            setOpen(next);
            if (next && events.length === 0) onReplay(task.id);
          }}
        >
          {Number.isFinite(worked) ? t('timeline.worked', { time: fmtDuration(worked) }) : statusName(status, lang)}
          <ChevronDown className="chev" size={11} strokeWidth={2.2} aria-hidden />
        </button>
      )}
      <div className={`wb-fold ${active || open ? '' : 'closed'}`}>
        <div>
          {entries.length > 0 ? (
            <>
              <TimelinePager window={window} setPage={setPage} />
              <ol className="wb-entries">
                {visibleEntries.map((entry, index) => (
                  <EntryRow
                    key={entry.key} entry={entry}
                    live={active && window.start + index === entries.length - 1}
                    old={window.start + index < initialCount.current}
                  />
                ))}
              </ol>
            </>
          ) : !active && open ? <p className="wb-note" style={{ margin: '8px 0 10px' }}>{t('timeline.empty')}</p> : null}
        </div>
      </div>
      {active && (
        <div className="wb-working">
          <span className="wb-dots" aria-hidden><i /><i /><i /></span>
          <span className="wt">{stopping ? t('timeline.stopping') : activity}</span>
          <Elapsed since={started} />
        </div>
      )}
      {active && connection && connection !== 'live' && (
        <p className="wb-note">{connection === 'reconnecting' ? t('timeline.reconnect') : t('timeline.noConnection')}</p>
      )}
      {html && <div className="md" dangerouslySetInnerHTML={{ __html: html }} />}
      {failure && <FailureNote message={failure} />}
      {status === 'failed' && <FailedChecks verification={verification} />}
      {status === 'canceled' && <p className="wb-note">{t('timeline.stopped')}</p>}
      {cancelError && <p className="wb-note bad">{cancelError}</p>}
      {url && status === 'done' && <ArtifactCard type={task.type} title={title} url={url} verification={verification} onPreview={(file) => (file ? onPreview(task.id, file) : onPreview(task.id))} />}
    </section>
  );
});

function FailureNote({ message: raw }: { message: string }): React.JSX.Element {
  const { lang, t } = useI18n();
  const message = localizeServerText(raw, lang);
  const [more, setMore] = useState(false);
  const short = shortError(message);
  return (
    <div className="wb-note bad">
      {t('timeline.failed')}{short}
      {short !== message && <button type="button" onClick={() => setMore((v) => !v)}>{more ? t('common.collapse') : t('common.details')}</button>}
      {more && <div className="wb-ent" style={{ animation: 'none' }}><div className="detail">{message}</div></div>}
    </div>
  );
}
