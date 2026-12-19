// 过程时间线（#36 拆自 panels.tsx）：buildEntries / EntryRow / TurnThought / ChatTurnTimeline。
import { isValidElement, memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ProgressEvent, TurnToolEvent } from '@fcloud/shared';
import {
  Brain, ChevronDown, CircleAlert, FilePlus, FileText, FolderOpen, Globe, Lightbulb, PencilLine, RotateCw, Search, ShieldCheck, SquareTerminal, Wrench,
} from 'lucide-react';
import { Elapsed, fmtDuration } from './base.js';
import { localizeServerText } from '../server-text.js';
import { planTimelineWindow } from '../timeline-window.js';
import { translate, useI18n, type Lang, type MessageKey } from '../../i18n.js';

// ---------- 过程时间线（照 FinalCheck 桌面端 ProcessTimeline） ----------
// Thought · Ns（可展开看思考）、Write index.html  dist · 141ms、Terminal npm run build、FinalCheck 9/9 项通过。
export interface Entry {
  key: string;
  kind: 'thought' | 'tool' | 'verify' | 'error' | 'retry' | 'log';
  icon: ReactNode;
  label: string;
  /** 文件类工具：文件名（加粗）+ 目录（淡色）。 */
  file?: string;
  dir?: string;
  detail?: string;
  mono?: boolean;
  meta?: string;
  /** 进行中的思考：从这个时间点开始计时。 */
  since?: number;
  full?: string;
  ok?: boolean;
  /** 验收合并行：项数与未通过数。 */
  count?: number;
  failed?: number;
}

const ICON = { className: 'ic', strokeWidth: 1.8, 'aria-hidden': true } as const;

function toolLook(name: string): { icon: ReactNode; label: string; kind: 'file' | 'cmd' | 'other' } {
  const n = name.toLowerCase();
  if (n.includes('edit') || n.includes('patch') || n.includes('replace')) return { icon: <PencilLine {...ICON} />, label: 'Edit', kind: 'file' };
  if (n.includes('write') || n.includes('create_file')) return { icon: <FilePlus {...ICON} />, label: 'Write', kind: 'file' };
  if (n.includes('read') || n.includes('view')) return { icon: <FileText {...ICON} />, label: 'Read', kind: 'file' };
  if (n.includes('list') || n.includes('dir') || n === 'ls') return { icon: <FolderOpen {...ICON} />, label: 'List', kind: 'file' };
  if (n.includes('grep') || n.includes('search') || n.includes('find') || n.includes('glob')) return { icon: <Search {...ICON} />, label: 'Search', kind: 'cmd' };
  if (n.includes('exec') || n.includes('bash') || n.includes('run') || n.includes('shell') || n.includes('command')) return { icon: <SquareTerminal {...ICON} />, label: 'Terminal', kind: 'cmd' };
  if (n.includes('screenshot') || n.includes('browser') || n.includes('fetch')) return { icon: <Globe {...ICON} />, label: 'Browser', kind: 'cmd' };
  return { icon: <Wrench {...ICON} />, label: name, kind: 'other' };
}

/** 工具的关键参数：新事件有 target；老事件从 summary（「write_file /workspace/dist/a.css (第 97 行)」）里拆。 */
function toolTarget(name: string, summary: string, target?: string): { value: string; extra?: string } {
  if (target) return { value: target };
  let rest = summary.startsWith(`${name} `) ? summary.slice(name.length + 1) : summary;
  const extra = rest.match(/\s*[（(]([^()（）]*)[)）]\s*$/);
  if (extra) rest = rest.slice(0, extra.index);
  return { value: rest.trim(), ...(extra?.[1] ? { extra: extra[1] } : {}) };
}

function splitPath(path: string): { file: string; dir: string } {
  const clean = path.replace(/\\/g, '/').replace(/^\/workspace\//, '').replace(/\/+$/, '');
  const i = clean.lastIndexOf('/');
  return i >= 0 ? { file: clean.slice(i + 1), dir: clean.slice(0, i) } : { file: clean, dir: '' };
}

const fmtThought = (ms: number): string => {
  const s = Math.max(0, ms / 1000);
  return s < 10 ? `${s.toFixed(1)}s` : s < 60 ? `${Math.round(s)}s` : fmtDuration(ms);
};
const fmtToolMs = (ms: number): string => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);

/** 把一行原始错误压成一句话（长报错放进可展开的详情）。 */
export function shortError(message: string): string {
  const first = message.split('\n')[0]!.trim();
  const cut = first.split(/[：:]\s*(?=[A-Za-z])/)[0]!.trim();
  const text = cut.length >= 6 ? cut : first;
  return text.length > 80 ? `${text.slice(0, 78)}…` : text;
}

/** 对话里的工具名 → 给人看的名字（3.14.2：以前直接显示 remember / forget）。 */
const CHAT_TOOL_LABELS: Record<string, Record<Lang, string>> = {
  remember: { zh: '记住', en: 'Remembered' },
  forget: { zh: '忘掉', en: 'Forgot' },
  search_past_chats: { zh: '搜索过往对话', en: 'Searched past chats' },
};

export const THINKING = /^第 \d+ 轮：思考中$/;
export const CALLING = /^调用工具 /;
export const WRITING = /^生成工具调用 /;

export function buildEntries(events: readonly (ProgressEvent | TurnToolEvent)[], lang: Lang): Entry[] {
  const out: Entry[] = [];
  const t = (key: MessageKey, vars?: Record<string, string | number>): string => translate(lang, key, vars);
  let sawRunning = false;
  let attempt = 1;
  let thinkingSince: number | undefined;
  let liveText = '';
  let verify: Entry | undefined;
  for (const event of events) {
    if (event.kind !== 'tool' || !event.data.name.startsWith('verify')) verify = undefined;
    if (event.kind === 'status') {
      if (event.data.status === 'running') {
        if (sawRunning) {
          attempt += 1;
          out.push({ key: `r${event.seq}`, kind: 'retry', icon: <RotateCw {...ICON} />, label: t('timeline.retry'), detail: t('timeline.attempt', { n: attempt }), meta: `${attempt}/3` });
        }
        sawRunning = true;
      }
      if (event.data.status !== 'running') thinkingSince = undefined;
      continue;
    }
    if (event.kind === 'step') {
      // 「第 N 轮：思考中」只用来给进行中的思考计时；「调用工具 X」交给底部状态行。都不单独占一行。
      if (THINKING.test(event.data.title)) { thinkingSince = Date.parse(event.ts); liveText = ''; }
      else if (WRITING.test(event.data.title)) thinkingSince = undefined;
      else if (!CALLING.test(event.data.title)) {
        out.push({ key: `s${event.seq}`, kind: 'log', icon: <Lightbulb {...ICON} />, label: t('timeline.step'), detail: localizeServerText(event.data.title, lang) });
      }
      continue;
    }
    if (event.kind === 'thought') {
      if (event.data.live) {
        // 进行中的思考快照：只刷新最后那行 Thinking 的预览
        if (thinkingSince === undefined) thinkingSince = Date.parse(event.ts) - event.data.ms;
        liveText = event.data.text;
        continue;
      }
      thinkingSince = undefined;
      const text = event.data.text.trim();
      out.push({
        key: `h${event.seq}`, kind: 'thought', icon: <Brain {...ICON} />, label: t('timeline.thought'), meta: `· ${fmtThought(event.data.ms)}`,
        detail: text.replace(/\s+/g, ' ').slice(0, 90), ...(text ? { full: text } : {}),
      });
      continue;
    }
    if (event.kind === 'tool') {
      thinkingSince = undefined;
      const { name, summary, ok, durationMs, target } = event.data;
      if (name.startsWith('verify')) {
        // 连续的验收项并成一行：FinalCheck 9/9 项通过（点开看每一项）
        // worker 出的 summary 一直是中文，英文界面在这里按 verify-text.ts 的规则翻译后再拼。
        const line = `${ok ? '✓' : '✗'} ${localizeServerText(summary, lang)}`;
        if (!verify) {
          verify = { key: `v${event.seq}`, kind: 'verify', icon: <ShieldCheck {...ICON} />, label: 'FinalCheck', count: 0, failed: 0, full: '' };
          out.push(verify);
        }
        verify.count = (verify.count ?? 0) + 1;
        verify.failed = (verify.failed ?? 0) + (ok ? 0 : 1);
        verify.ok = verify.failed === 0;
        verify.detail = verify.failed
          ? t('timeline.verifyFail', { failed: verify.failed, count: verify.count })
          : t('timeline.verifyPass', { count: verify.count });
        verify.full = verify.full ? `${verify.full}\n${line}` : line;
        if (durationMs > 0) verify.meta = `· ${fmtToolMs(durationMs)}`;
        continue;
      }
      const look = toolLook(name);
      const targetInfo = toolTarget(name, summary, target);
      const meta = [targetInfo.extra, durationMs > 0 ? fmtToolMs(durationMs) : ''].filter(Boolean).join(' · ');
      const chatLabel = 'turnId' in event ? CHAT_TOOL_LABELS[name]?.[lang] : undefined;
      const base = { key: `t${event.seq}`, kind: 'tool' as const, icon: look.icon, label: chatLabel ?? ('turnId' in event ? localizeServerText(name, lang) : look.label), ok, ...(meta ? { meta: `· ${meta}` } : {}) };
      const looksLikePath = /[/\.]/.test(targetInfo.value) && !/\s/.test(targetInfo.value);
      // 3.14.2：展开内容和这一行显示的一模一样（例如对话里的 remember），就不给展开。
      const shownAgain = summary.trim() === name || summary.trim() === `${name} ${targetInfo.value}`.trim();
      const full = (looksLikePath || shownAgain) && ok ? undefined : `${name}\n${summary}`;
      if (look.kind === 'file' && looksLikePath) {
        const { file, dir } = splitPath(targetInfo.value);
        out.push({ ...base, file, dir, ...(full ? { full } : {}) });
      } else {
        out.push({ ...base, detail: chatLabel ? localizeServerText(targetInfo.value || summary, lang) : (targetInfo.value || summary), mono: look.kind === 'cmd', ...(full ? { full } : {}) });
      }
      continue;
    }
    if (event.kind === 'error') {
      out.push({ key: `e${event.seq}`, kind: 'error', icon: <CircleAlert {...ICON} />, label: t('timeline.error'), detail: shortError(localizeServerText(event.data.message, lang)), full: localizeServerText(event.data.message, lang), ok: false });
    }
  }
  if (thinkingSince !== undefined) {
    const preview = liveText.replace(/\s+/g, ' ').trim();
    out.push({
      key: `live-thought`, kind: 'thought', icon: <Brain {...ICON} />, label: t('timeline.thinking'), since: thinkingSince,
      ...(preview ? { detail: preview.length > 90 ? `…${preview.slice(-90)}` : preview } : {}),
    });
  }
  return out;
}

interface EntryToggle { open: boolean; controls: string; label: string; onClick: () => void }

export const EntryRow = memo(function EntryRow({ entry, live, old, toggle, flash }: {
  entry: Entry; live: boolean; old: boolean; toggle?: EntryToggle; flash?: boolean;
}): React.JSX.Element {
  const cls = `wb-ent k-${entry.kind} ${live ? 'live' : ''} ${old ? 'old' : ''} ${entry.kind === 'error' || entry.ok === false ? 'bad' : ''} ${entry.kind === 'retry' ? 'retry' : ''}`;
  const line = (
    <>
      {entry.icon}
      <span className="lb">{entry.label}</span>
      {entry.file !== undefined ? (
        <span className="dt"><b className="fn">{entry.file}</b>{entry.dir && <span className="dir">{entry.dir}</span>}</span>
      ) : entry.detail ? <span className={`dt ${entry.mono ? 'mono' : ''} ${entry.kind === 'thought' ? 'pv' : ''}`}>{entry.detail}</span> : <span className="dt" />}
      {entry.since !== undefined ? <span className="ms"><Elapsed since={entry.since} /></span> : entry.meta && <span className="ms">{entry.meta}</span>}
      {(toggle || entry.full) && <ChevronDown className="chev" size={11} strokeWidth={2.2} aria-hidden />}
    </>
  );
  if (toggle) {
    return <li className={cls} data-flash={flash || undefined}>
      <button type="button" className="line wb-chat-timeline-toggle" aria-label={toggle.label} aria-describedby={`${toggle.controls}-summary`}
        aria-expanded={toggle.open} aria-controls={toggle.controls} onClick={toggle.onClick}>
        <span key={entry.key} id={`${toggle.controls}-summary`} className="wb-chat-timeline-preview">{line}</span>
      </button>
    </li>;
  }
  if (!entry.full) return <li className={cls}><div className="line">{line}</div></li>;
  return (
    <li className={cls}>
      <details>
        <summary>{line}</summary>
        <div className={`detail ${entry.kind === 'thought' ? 'prose' : ''}`}>{entry.full}</div>
      </details>
    </li>
  );
}, (before, after) => {
  if (before.live !== after.live || before.old !== after.old || before.toggle !== after.toggle || before.flash !== after.flash) return false;
  const { icon: a, ...previous } = before.entry;
  const { icon: b, ...next } = after.entry;
  return (a === b || (isValidElement(a) && isValidElement(b) && a.type === b.type))
    && (Object.keys(previous) as (keyof typeof previous)[]).every((key) => previous[key] === next[key])
    && Object.keys(previous).length === Object.keys(next).length;
});

/** 对话回合（不建任务的普通回复）上方的思考链：进行中 Thinking + 计时，结束后 Thought · 耗时（#51）。 */
export interface ChatThought { ms: number; text: string; live: boolean; since: number }
function chatThoughtEntry(thought: ChatThought, lang: Lang): Entry {
  const text = thought.text.trim();
  const preview = text.replace(/\s+/g, ' ');
  return thought.live
    ? { key: 'turn-thought', kind: 'thought', icon: <Brain {...ICON} />, label: translate(lang, 'timeline.thinking'), since: thought.since,
      ...(preview ? { detail: preview.length > 90 ? `…${preview.slice(-90)}` : preview } : {}) }
    : { key: 'turn-thought', kind: 'thought', icon: <Brain {...ICON} />, label: translate(lang, 'timeline.thought'), meta: `· ${fmtThought(thought.ms)}`,
      detail: preview.slice(0, 90), ...(text ? { full: text } : {}) };
}
export const TurnThought = memo(function TurnThought({ thought }: { thought: ChatThought }): React.JSX.Element {
  const { lang } = useI18n();
  const entry = chatThoughtEntry(thought, lang);
  return <ol className="wb-entries wb-turn-thought"><EntryRow entry={entry} live={thought.live} old={false} /></ol>;
});

export function TimelinePager({ window, setPage }: { window: ReturnType<typeof planTimelineWindow>; setPage: (page: number | null) => void }): React.JSX.Element | null {
  const { t } = useI18n();
  if (window.pages <= 1) return null;
  return (
    <nav className="wb-pager" aria-label={t('timeline.pagerAria')}>
      <span className="pgs">{t('timeline.range', { start: window.start + 1, end: window.end, total: window.total })}</span>
      <button type="button" disabled={!window.hasEarlier} onClick={() => setPage(0)}>{t('timeline.earliest')}</button>
      <button type="button" disabled={!window.hasEarlier} onClick={() => setPage(window.page - 1)}>{t('timeline.earlier')}</button>
      <button type="button" disabled={!window.hasLater} onClick={() => setPage(window.page + 1 === window.lastPage ? null : window.page + 1)}>{t('timeline.later')}</button>
      <button type="button" disabled={!window.hasLater} onClick={() => setPage(null)}>{t('timeline.latest')}</button>
    </nav>
  );
}

export const ChatTurnTimeline = memo(function ChatTurnTimeline({ active, replying, toolEvents, thought, activity, startedAt, finishedAt }: {
  active: boolean; replying?: boolean; toolEvents: TurnToolEvent[]; thought?: ChatThought; activity?: ChatThought; startedAt?: string; finishedAt?: string;
}): React.JSX.Element {
  const { lang, t } = useI18n();
  const panelId = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const initialSeq = useRef(toolEvents.at(-1)?.seq ?? 0);
  const [activeOpen, setActiveOpen] = useState(false);
  const [finishedOpen, setFinishedOpen] = useState(false);
  const [page, setPage] = useState<number | null>(null);
  const [placement, setPlacement] = useState<{ above: boolean; height: number }>();
  const entries = useMemo(() => buildEntries(toolEvents, lang), [toolEvents, lang]);
  const thoughtEntry = thought && chatThoughtEntry(thought, lang);
  const latest = entries.at(-1) ?? (activity && chatThoughtEntry(activity, lang)) ?? thoughtEntry
    ?? { key: 'pending', kind: 'thought', icon: <Brain {...ICON} />, label: t('timeline.thinking') };
  const expandedEntries = thoughtEntry ? [thoughtEntry, ...entries] : entries;
  const open = active ? activeOpen : finishedOpen;
  const window = planTimelineWindow(expandedEntries.length, page);
  const label = t(open ? 'timeline.collapseAria' : 'timeline.expandAria');
  const toggle = useCallback((): void => {
    if (active) setActiveOpen((value) => !value);
    else setFinishedOpen((value) => !value);
    setPage(null);
  }, [active]);
  const trigger = useMemo((): EntryToggle => ({ open, controls: panelId, label, onClick: toggle }), [open, panelId, label, toggle]);
  useLayoutEffect(() => {
    const node = anchor.current;
    if (!active || !open || !node) return;
    const viewport = node.closest('.wb-scroll');
    const update = (): void => {
      const row = node.getBoundingClientRect();
      const bounds = viewport?.getBoundingClientRect();
      const above = row.top - (bounds?.top ?? 0);
      const below = (bounds?.bottom ?? globalThis.innerHeight) - row.bottom;
      const next = { above: above > below, height: Math.max(0, Math.min(288, Math.floor(Math.max(above, below) - 6))) };
      setPlacement((old) => old?.above === next.above && old.height === next.height ? old : next);
    };
    update();
    viewport?.addEventListener('scroll', update, { passive: true });
    globalThis.addEventListener('resize', update);
    const observer = viewport && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    if (viewport) observer?.observe(viewport);
    return () => {
      viewport?.removeEventListener('scroll', update);
      globalThis.removeEventListener('resize', update);
      observer?.disconnect();
    };
  }, [active, open]);
  const first = toolEvents[0];
  const start = startedAt ? Date.parse(startedAt) : first ? Date.parse(first.ts) - first.data.durationMs : NaN;
  const elapsed = finishedAt ? Date.parse(finishedAt) - start : NaN;
  const panel = (
    <div id={panelId} hidden={!open} className={active ? 'wb-chat-timeline-overlay' : undefined}
      {...(active && placement ? { 'data-above': placement.above || undefined, style: { maxHeight: placement.height } } : {})}>
      {open && <>
        <TimelinePager window={window} setPage={setPage} />
        <ol className="wb-entries wb-chat-timeline-list">
          {expandedEntries.slice(window.start, window.end).map((entry) => <EntryRow key={entry.key} entry={entry} live={false} old />)}
        </ol>
      </>}
    </div>
  );
  return (
    <div className="wb-chat-timeline" ref={anchor} data-active={active || undefined}
      role={active && replying ? 'group' : undefined} aria-label={active && replying ? t('assistant.replying') : undefined}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.stopPropagation();
        toggle();
        anchor.current?.querySelector<HTMLButtonElement>('.wb-chat-timeline-toggle, .wb-worked')?.focus();
      }}>
      {active ? (
        <ol className={open ? 'wb-chat-timeline-anchor' : 'wb-entries wb-chat-timeline-anchor'}>
          <EntryRow entry={latest} live={true} old flash={(toolEvents.at(-1)?.seq ?? 0) > initialSeq.current}
            {...(expandedEntries.length > 0 ? { toggle: trigger } : {})} />
        </ol>
      ) : (
        <button type="button" className="wb-worked" aria-label={label} aria-expanded={open} aria-controls={panelId} onClick={toggle}>
          {Number.isFinite(elapsed) && elapsed >= 0 ? t('timeline.worked', { time: fmtDuration(elapsed) }) : t('timeline.process')}
          <ChevronDown className="chev" size={11} strokeWidth={2.2} aria-hidden />
        </button>
      )}
      {panel}
    </div>
  );
});
