// 工作台的展示组件（#36）：照 FinalCheck 桌面端还原。设计稿 docs/design/workbench-prototype.html。
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isOfficeTaskType, isTerminal } from '@fcloud/shared';
import type { Conversation, MemorySource, ProgressEvent, Task, TaskResultFile, TaskStatus, TaskType } from '@fcloud/shared';
import {
  ArrowUp, Brain, Check, ChevronDown, CircleAlert, CircleCheck, Clapperboard, Code, Copy, EyeOff, ExternalLink, FileText,
  FilePlus, FolderOpen, Globe, LayoutTemplate, Lightbulb, Maximize2, PencilLine, Presentation, RotateCw, Search, ShieldCheck, Sheet, Square, SquareTerminal, Trash2, Wrench, X,
} from 'lucide-react';
import { renderMarkdown } from './markdown.js';
import { fullPrompt, KIND_META, templatesOf, type Template, type TemplateKind } from './templates.js';
import { TEMPLATE_DEMOS, TEMPLATE_VIDEO_DEMOS, videoDemoSrc } from './template-demos.js';
import type { ProgressConnection } from './progress.js';
import { planTimelineWindow } from './timeline-window.js';
import { queueLabel, useQueuePosition } from './queue-position.js';
import { ApiRequestError } from '../api.js';

// issue #44 引入 docx / xlsx 后 TaskType 有 6 个取值；这里只补名字让 Record<TaskType> 的
// 穷举成立（否则全仓 typecheck 失败）。**不是**恢复 #50 删掉的产物类型选择器。
export const taskTypeNames: Record<TaskType, string> = {
  site: '网站', slides: '幻灯片', video: '视频', review: '代码审查', docx: 'Word 文档', xlsx: 'Excel 表格',
};

const statusNames: Record<TaskStatus, string> = {
  queued: '排队中', running: '运行中', verifying: 'FinalCheck 验收中', done: '已完成', failed: '失败', canceled: '已取消',
};

export const conversationName = (conversation: Conversation): string => conversation.title.trim() || '新会话';

export function TypeIcon({ type, size = 15 }: { type: TaskType; size?: number }): React.JSX.Element {
  const Icon = type === 'site' ? Globe : type === 'slides' ? Presentation : type === 'video' ? Clapperboard : Code;
  return <Icon size={size} strokeWidth={1.7} aria-hidden />;
}

export function LogoMark({ size = 20 }: { size?: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" aria-hidden="true">
      <defs>
        <linearGradient id="wb-lb" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#2a2a30" /><stop offset="1" stopColor="#151518" /></linearGradient>
        <linearGradient id="wb-la" gradientUnits="userSpaceOnUse" x1="130" y1="130" x2="440" y2="390">
          <stop offset="0" stopColor="#f0d29c" /><stop offset=".55" stopColor="#d9a95c" /><stop offset="1" stopColor="#b8843e" />
        </linearGradient>
      </defs>
      <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#wb-lb)" />
      <g fill="none" stroke="url(#wb-la)" strokeWidth="34" strokeLinecap="round" strokeLinejoin="round" transform="translate(-14 0)">
        <path d="M140 362 V196 q0 -44 44 -44 H226" /><path d="M140 258 H208" />
        <path d="M392 200 A88 88 0 1 0 374 338" /><path d="M356 272 L384 300 L436 240" />
      </g>
    </svg>
  );
}

// ---------- 时间 ----------
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m ${Math.floor((ms % 60_000) / 1000)}s`;
}

export function relTime(iso: string, now = Date.now()): string {
  const min = (now - Date.parse(iso)) / 60_000;
  if (!Number.isFinite(min)) return '';
  if (min < 1) return '刚刚';
  if (min < 60) return `${Math.floor(min)}m`;
  if (min < 1440) return `${Math.floor(min / 60)}h`;
  return `${Math.floor(min / 1440)}d`;
}

/** 只重绘自己的计时器，不让整条对话每秒重渲染。 */
function Elapsed({ since }: { since: number }): React.JSX.Element {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return <span className="el">{s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`}</span>;
}

// ---------- 侧栏会话列表 ----------
export function SessionList({ conversations, selectedId, runningId, busy, onSelect, onDelete, onRename }: {
  conversations: Conversation[];
  selectedId: string | null;
  runningId: string | null;
  busy: boolean;
  onSelect: (id: string) => void;
  onDelete: (conversation: Conversation) => void;
  onRename: (conversation: Conversation, title: string) => Promise<void>;
}): React.JSX.Element {
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [renameError, setRenameError] = useState<string>();
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!editing) return;
    const el = input.current;
    if (!el) return;
    el.focus();
    el.select();
  }, [editing]);
  if (conversations.length === 0) return <p className="wb-empty-list">还没有对话</p>;
  const begin = (conversation: Conversation): void => {
    setEditing(conversation.id);
    setDraft(conversationName(conversation));
    setRenameError(undefined);
  };
  const cancel = (): void => {
    setEditing(null);
    setDraft('');
    setRenameError(undefined);
  };
  const save = async (conversation: Conversation): Promise<void> => {
    const title = draft.trim();
    if (!title) {
      setRenameError('标题不能为空');
      input.current?.focus();
      return;
    }
    if (!saving && title !== conversationName(conversation)) {
      setSaving(true);
      try {
        await onRename(conversation, title);
      } catch (cause) {
        setRenameError(cause instanceof ApiRequestError ? cause.message : '重命名失败，请重试。');
        return;
      } finally {
        setSaving(false);
      }
    }
    cancel();
  };
  return (
    <nav aria-label="会话列表" style={{ display: 'contents' }}>
      <ul className="wb-list">
        {conversations.map((conversation) => {
          const on = conversation.id === selectedId;
          const isEditing = editing === conversation.id;
          return (
            <li key={conversation.id} className={`wb-row ${on ? 'on' : ''} ${isEditing ? 'editing' : ''}`}>
              {isEditing ? (
                <form
                  className="wb-rename" onSubmit={(event) => { event.preventDefault(); void save(conversation); }}
                  onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); cancel(); } }}
                >
                  <input
                    ref={input} value={draft} maxLength={200} disabled={saving}
                    aria-label="会话名称" onChange={(event) => setDraft(event.target.value)}
                  />
                  <button type="submit" className="icon-btn ok" disabled={saving} aria-label="保存会话名称"><Check size={15} aria-hidden /></button>
                </form>
              ) : (
                <>
                  <button
                    type="button" aria-current={on ? 'page' : undefined}
                    onClick={() => onSelect(conversation.id)}
                    onDoubleClick={() => begin(conversation)}
                  >
                    <span style={{ width: 12, flexShrink: 0, display: 'grid', placeItems: 'center' }}>
                      {runningId === conversation.id && <span className="wb-dots sm" aria-label="运行中"><i /><i /><i /></span>}
                    </span>
                    <span className="tt">{conversationName(conversation)}</span>
                    <span className="tm">{relTime(conversation.updatedAt)}</span>
                  </button>
                  <button
                    type="button" className="icon-btn ren" disabled={busy}
                    aria-label={`重命名会话「${conversationName(conversation)}」`} title="重命名"
                    onClick={() => begin(conversation)}
                  >
                    <PencilLine size={14} aria-hidden />
                  </button>
                  <button
                    type="button" className="icon-btn del" disabled={busy}
                    aria-label={`删除会话「${conversationName(conversation)}」`} onClick={() => onDelete(conversation)}
                  >
                    <Trash2 size={14} aria-hidden />
                  </button>
                </>
              )}
              {isEditing && renameError && <p className="wb-row-err" role="alert">{renameError}</p>}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

// ---------- 助手的普通回复（对话，不带任务） ----------
/**
 * 「已用记忆」小标（issue #82 第 8 条）。
 *
 * ChatGPT 的 Sources / Claude 的记忆提示都放在回复下方：一行小字，点开看来源清单。
 * 记忆条目可点「删除」（直接调 DELETE /api/memory/:id，删了就立刻消失），
 * 过去的对话只显示标题（点开无法跳转就不做成按钮，避免点了没反应）。
 */
export const MemorySources = memo(function MemorySources({ sources, onDelete }: {
  sources: MemorySource[];
  /**
   * 删掉某条记忆（由父组件发请求）。reject 表示删除失败，本组件负责给提示（预审第 3 条）。
   */
  onDelete?: (id: number) => Promise<void>;
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  /** 删成功的记忆：立刻从清单里消失（否则删完还挂着，看着像没删掉）。 */
  const [removed, setRemoved] = useState<number[]>([]);
  const [deleting, setDeleting] = useState<number | null>(null);
  const [error, setError] = useState<string>();
  if (sources.length === 0) return null;
  const memories = sources.filter((s): s is Extract<MemorySource, { kind: 'memory' }> => s.kind === 'memory');
  const chats = sources.filter((s): s is Extract<MemorySource, { kind: 'chat' }> => s.kind === 'chat');
  const shownMemories = memories.filter((m) => !removed.includes(m.id));
  const live = shownMemories.length + chats.length;
  // 全删光了还留着失败的提示（否则用户看不到错误）
  if (live === 0) return error ? <p className="wb-note bad" role="alert">{error}</p> : null;

  async function remove(id: number): Promise<void> {
    if (!onDelete || deleting !== null) return;
    setDeleting(id);
    setError(undefined);
    try {
      await onDelete(id);
      setRemoved((current) => current.includes(id) ? current : [...current, id]);
    } catch (cause) {
      setError(cause instanceof ApiRequestError ? cause.message : '没能删除这条记忆，请稍后重试。');
    } finally {
      setDeleting(null);
    }
  }

  return (
    <div className="wb-sources">
      <button type="button" className="src-chip" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Brain size={12} strokeWidth={2} aria-hidden />
        <span>已用记忆 · {live}</span>
        <ChevronDown className="chev" size={11} strokeWidth={2.2} aria-hidden />
      </button>
      {/* 删除失败时给一句人话，不吞错误（预审第 3 条） */}
      {error && <p className="wb-note bad" role="alert">{error}</p>}
      <div className={`wb-fold ${open ? '' : 'closed'}`}>
        <div>
          <ul className="src-list">
            {shownMemories.map((m) => (
              <li key={`m-${m.id}`} className={deleting === m.id ? 'busy' : undefined}>
                <span className="tag">记忆</span>
                <b>{m.topic}</b>
                {onDelete && (
                  <button
                    type="button" className="src-del" aria-label={`删除记忆「${m.topic}」`} disabled={deleting === m.id}
                    onClick={() => void remove(m.id)}
                  >
                    <Trash2 size={11} aria-hidden />
                  </button>
                )}
              </li>
            ))}
            {chats.map((c) => (
              <li key={`c-${c.conversationId}`}>
                <span className="tag alt">过去对话</span>
                <span className="tt">{c.title || '未命名会话'}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
});

export const AssistantText = memo(function AssistantText({ text, streaming }: { text: string; streaming?: boolean }): React.JSX.Element {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return (
    <section className="wb-a" aria-label="助手回复">
      <div className="md" dangerouslySetInnerHTML={{ __html: html }} />
      {streaming && <span className="wb-dots" aria-label="正在回复"><i /><i /><i /></span>}
    </section>
  );
});

// ---------- 用户消息 ----------
export const UserBubble = memo(function UserBubble({ text, pending }: { text: string; pending?: boolean }): React.JSX.Element {
  const [copied, setCopied] = useState(false);
  return (
    <div className={`wb-u ${pending ? 'pending' : ''}`} aria-label="你的消息">
      <div className="b glass-bubble">{text}</div>
      {!pending && (
        <div className="acts">
          <button
            type="button" title="复制" aria-label="复制这条消息"
            onClick={() => {
              void navigator.clipboard?.writeText(text);
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            }}
          >
            {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
          </button>
        </div>
      )}
    </div>
  );
});

// ---------- 过程时间线（照 FinalCheck 桌面端 ProcessTimeline） ----------
// Thought · Ns（可展开看思考）、Write index.html  dist · 141ms、Terminal npm run build、FinalCheck 9/9 项通过。
interface Entry {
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

const THINKING = /^第 \d+ 轮：思考中$/;
const CALLING = /^调用工具 /;
const WRITING = /^生成工具调用 /;

function buildEntries(events: ProgressEvent[]): Entry[] {
  const out: Entry[] = [];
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
          out.push({ key: `r${event.seq}`, kind: 'retry', icon: <RotateCw {...ICON} />, label: '重试', detail: `第 ${attempt} 次执行`, meta: `${attempt}/3` });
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
        out.push({ key: `s${event.seq}`, kind: 'log', icon: <Lightbulb {...ICON} />, label: 'Step', detail: event.data.title });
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
        key: `h${event.seq}`, kind: 'thought', icon: <Brain {...ICON} />, label: 'Thought', meta: `· ${fmtThought(event.data.ms)}`,
        detail: text.replace(/\s+/g, ' ').slice(0, 90), ...(text ? { full: text } : {}),
      });
      continue;
    }
    if (event.kind === 'tool') {
      thinkingSince = undefined;
      const { name, summary, ok, durationMs, target } = event.data;
      if (name.startsWith('verify')) {
        // 连续的验收项并成一行：FinalCheck 9/9 项通过（点开看每一项）
        const line = `${ok ? '✓' : '✗'} ${summary}`;
        if (!verify) {
          verify = { key: `v${event.seq}`, kind: 'verify', icon: <ShieldCheck {...ICON} />, label: 'FinalCheck', count: 0, failed: 0, full: '' };
          out.push(verify);
        }
        verify.count = (verify.count ?? 0) + 1;
        verify.failed = (verify.failed ?? 0) + (ok ? 0 : 1);
        verify.ok = verify.failed === 0;
        verify.detail = verify.failed ? `${verify.failed} 项未通过 · 共 ${verify.count} 项` : `${verify.count} 项全部通过`;
        verify.full = verify.full ? `${verify.full}\n${line}` : line;
        if (durationMs > 0) verify.meta = `· ${fmtToolMs(durationMs)}`;
        continue;
      }
      const look = toolLook(name);
      const t = toolTarget(name, summary, target);
      const meta = [t.extra, durationMs > 0 ? fmtToolMs(durationMs) : ''].filter(Boolean).join(' · ');
      const base = { key: `t${event.seq}`, kind: 'tool' as const, icon: look.icon, label: look.label, ok, ...(meta ? { meta: `· ${meta}` } : {}) };
      const looksLikePath = /[/\.]/.test(t.value) && !/\s/.test(t.value);
      const full = looksLikePath && ok ? undefined : `${name}\n${summary}`;
      if (look.kind === 'file' && looksLikePath) {
        const { file, dir } = splitPath(t.value);
        out.push({ ...base, file, dir, ...(full ? { full } : {}) });
      } else {
        out.push({ ...base, detail: t.value || summary, mono: look.kind === 'cmd', ...(full ? { full } : {}) });
      }
      continue;
    }
    if (event.kind === 'error') {
      out.push({ key: `e${event.seq}`, kind: 'error', icon: <CircleAlert {...ICON} />, label: '出错', detail: shortError(event.data.message), full: event.data.message, ok: false });
    }
  }
  if (thinkingSince !== undefined) {
    const preview = liveText.replace(/\s+/g, ' ').trim();
    out.push({
      key: `live-thought`, kind: 'thought', icon: <Brain {...ICON} />, label: 'Thinking', since: thinkingSince,
      ...(preview ? { detail: preview.length > 90 ? `…${preview.slice(-90)}` : preview } : {}),
    });
  }
  return out;
}

const EntryRow = memo(function EntryRow({ entry, live, old }: { entry: Entry; live: boolean; old: boolean }): React.JSX.Element {
  const cls = `wb-ent k-${entry.kind} ${live ? 'live' : ''} ${old ? 'old' : ''} ${entry.kind === 'error' || entry.ok === false ? 'bad' : ''} ${entry.kind === 'retry' ? 'retry' : ''}`;
  const line = (
    <>
      {entry.icon}
      <span className="lb">{entry.label}</span>
      {entry.file !== undefined ? (
        <span className="dt"><b className="fn">{entry.file}</b>{entry.dir && <span className="dir">{entry.dir}</span>}</span>
      ) : entry.detail ? <span className={`dt ${entry.mono ? 'mono' : ''} ${entry.kind === 'thought' ? 'pv' : ''}`}>{entry.detail}</span> : <span className="dt" />}
      {entry.since !== undefined ? <span className="ms"><Elapsed since={entry.since} /></span> : entry.meta && <span className="ms">{entry.meta}</span>}
      {entry.full && <ChevronDown className="chev" size={11} strokeWidth={2.2} aria-hidden />}
    </>
  );
  if (!entry.full) return <li className={cls}><div className="line">{line}</div></li>;
  return (
    <li className={cls}>
      <details>
        <summary>{line}</summary>
        <div className={`detail ${entry.kind === 'thought' ? 'prose' : ''}`}>{entry.full}</div>
      </details>
    </li>
  );
});

/** 对话回合（不建任务的普通回复）上方的思考链：进行中 Thinking + 计时，结束后 Thought · 耗时（#51）。 */
export interface ChatThought { ms: number; text: string; live: boolean; since: number }
export const TurnThought = memo(function TurnThought({ thought }: { thought: ChatThought }): React.JSX.Element {
  const text = thought.text.trim();
  const preview = text.replace(/\s+/g, ' ');
  const entry: Entry = thought.live
    ? { key: 'turn-thought', kind: 'thought', icon: <Brain {...ICON} />, label: 'Thinking', since: thought.since,
      ...(preview ? { detail: preview.length > 90 ? `…${preview.slice(-90)}` : preview } : {}) }
    : { key: 'turn-thought', kind: 'thought', icon: <Brain {...ICON} />, label: 'Thought', meta: `· ${fmtThought(thought.ms)}`,
      detail: preview.slice(0, 90), ...(text ? { full: text } : {}) };
  return <ol className="wb-entries wb-turn-thought"><EntryRow entry={entry} live={thought.live} old={false} /></ol>;
});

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
  onPreview: (taskId: string) => void;
  onReplay: (taskId: string) => void;
  onStop: () => void;
}

export const AssistantTurn = memo(function AssistantTurn(props: TurnProps): React.JSX.Element {
  const { task, status, url, events, summary, verification, title, connection, stopping, cancelError, onPreview, onReplay, onStop } = props;
  const active = !isTerminal(status);
  const entries = useMemo(() => buildEntries(events), [events]);
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<number | null>(null);
  const window = useMemo(() => planTimelineWindow(entries.length, page), [entries.length, page]);
  const visibleEntries = entries.slice(window.start, window.end);
  // 首次渲染时已有的行不播放入场动画（只有新来的行才淡入）
  const initialCount = useRef(entries.length);
  const html = useMemo(() => (summary ? renderMarkdown(summary) : ''), [summary]);
  const started = Date.parse(task.startedAt ?? task.createdAt);
  const worked = task.finishedAt && task.startedAt ? Date.parse(task.finishedAt) - Date.parse(task.startedAt) : NaN;
  const lastStep = [...events].reverse().find((event) => event.kind === 'step' || event.kind === 'tool');
  // 和桌面端一样，状态行只用真实事件：Thinking / Calling X；没有事件时 Working
  const queueInfo = useQueuePosition(task.id, status === 'queued');
  const activity = status === 'queued' ? queueLabel(queueInfo) : status === 'verifying' ? 'FinalCheck 验收中…'
    : lastStep?.kind === 'step' ? (THINKING.test(lastStep.data.title) ? 'Thinking…'
      : CALLING.test(lastStep.data.title) ? `Calling ${lastStep.data.title.replace(CALLING, '')}…`
      : WRITING.test(lastStep.data.title) ? `Writing ${lastStep.data.title.replace(WRITING, '')}…` : lastStep.data.title)
    : 'Working…';
  const failure = status === 'failed' ? task.error ?? [...events].reverse().find((e) => e.kind === 'error')?.data.message : undefined;

  return (
    <section className={`wb-a ${status === 'failed' ? 'failed' : status === 'canceled' ? 'canceled' : ''}`} aria-label={`${taskTypeNames[task.type]}任务进度`}>
      <span role="status" className="sr-only" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
        {statusNames[status]}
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
          {Number.isFinite(worked) ? `Worked for ${fmtDuration(worked)}` : statusNames[status]}
          <ChevronDown className="chev" size={11} strokeWidth={2.2} aria-hidden />
        </button>
      )}
      <div className={`wb-fold ${active || open ? '' : 'closed'}`}>
        <div>
          {entries.length > 0 ? (
            <>
              {window.pages > 1 && (
                <nav className="wb-pager" aria-label="过程记录分页">
                  <span className="pgs">过程 {window.start + 1}–{window.end} / 共 {window.total} 条</span>
                  <button type="button" disabled={!window.hasEarlier} onClick={() => setPage(0)}>最早</button>
                  <button type="button" disabled={!window.hasEarlier} onClick={() => setPage(window.page - 1)}>更早</button>
                  <button type="button" disabled={!window.hasLater} onClick={() => setPage(window.page + 1 === window.lastPage ? null : window.page + 1)}>更后</button>
                  <button type="button" disabled={!window.hasLater} onClick={() => setPage(null)}>最新</button>
                </nav>
              )}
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
          ) : !active && open ? <p className="wb-note" style={{ margin: '8px 0 10px' }}>没有可显示的过程记录</p> : null}
        </div>
      </div>
      {active && (
        <div className="wb-working">
          <span className="wb-dots" aria-hidden><i /><i /><i /></span>
          <span className="wt">{stopping ? '正在停止…' : activity}</span>
          <Elapsed since={started} />
          <button type="button" className="wb-stop" disabled={stopping} onClick={onStop} aria-label={stopping ? '正在停止任务' : '停止任务'}>
            <Square size={9} fill="currentColor" aria-hidden /> {stopping ? '停止中' : '停止'}
          </button>
        </div>
      )}
      {active && connection && connection !== 'live' && (
        <p className="wb-note">{connection === 'reconnecting' ? '进度连接中断，正在重连…' : '无法读取任务进度。'}</p>
      )}
      {html && <div className="md" dangerouslySetInnerHTML={{ __html: html }} />}
      {failure && <FailureNote message={failure} />}
      {status === 'failed' && <FailedChecks verification={verification} />}
      {status === 'canceled' && <p className="wb-note">已停止</p>}
      {cancelError && <p className="wb-note bad">{cancelError}</p>}
      {url && status === 'done' && <ArtifactCard type={task.type} title={title} url={url} verification={verification} onPreview={() => onPreview(task.id)} />}
    </section>
  );
});

function FailureNote({ message }: { message: string }): React.JSX.Element {
  const [more, setMore] = useState(false);
  const short = shortError(message);
  return (
    <div className="wb-note bad">
      任务失败：{short}
      {short !== message && <button type="button" onClick={() => setMore((v) => !v)}>{more ? '收起' : '详情'}</button>}
      {more && <div className="wb-ent" style={{ animation: 'none' }}><div className="detail">{message}</div></div>}
    </div>
  );
}

// ---------- 成果卡 ----------
/** FinalCheck 验收结果（worker #40 写进 task_result.checks；老任务没有）。 */
export interface CheckItem { name: string; ok: boolean; detail?: string; summary?: string }
export interface Verification {
  checks: CheckItem[];
  screenshots: string[];
  /** slides 新任务：.pptx / .pdf 两个下载文件；老任务没有。 */
  files?: TaskResultFile[];
}

/** 文件型任务用验收截图做卡片预览；老 slides 任务（没有 files）继续走 iframe。 */
export function officePreviewUrl(type: TaskType, verification?: Verification): string | undefined {
  if (isOfficeTaskType(type)) return verification?.screenshots[0];
  if (type === 'slides' && verification?.files?.length) return verification?.screenshots[0];
  return undefined;
}

const CHECK_NAMES: Array<[RegExp, string]> = [
  [/^verify\.infra/, '自动验收'],
  [/^verify\.slides\.open/, '文件'],
  [/^verify\.slides\.pages/, '页数'],
  [/^verify\.slides\.blank/, '空白页'],
  [/^verify\.slides\.font/, '中文字体'],
  [/^verify\.slides\.aspect/, '版式'],
  [/^verify\.slides\.pdf/, 'PDF'],
  [/^verify\.slides\.preview/, '预览'],
  [/desktop/, '桌面'], [/mobile/, '手机'], [/links?/, '链接'], [/video/, '视频'],
];
const checkLabel = (name: string): string => CHECK_NAMES.find(([re]) => re.test(name))?.[1] ?? '检查';
const checkText = (check: CheckItem): string => check.detail ?? check.summary ?? check.name;
const shotLabel = (url: string): string => /mobile/i.test(url) ? '手机 390' : /desktop/i.test(url) ? '桌面 1440' : '截图';

function VerifyFooter({ verification }: { verification?: Verification }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const checks = verification?.checks ?? [];
  const shots = verification?.screenshots ?? [];
  if (checks.length === 0 && shots.length === 0) {
    return <div className="ok neutral"><Check size={13} strokeWidth={2.2} aria-hidden />已上线<span>· 产物已生成</span></div>;
  }
  const failed = checks.filter((check) => !check.ok);
  return (
    <>
      <button type="button" className={`ok ${failed.length ? 'warn' : ''}`} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {failed.length ? <CircleAlert size={13} strokeWidth={2.2} aria-hidden /> : <Check size={13} strokeWidth={2.2} aria-hidden />}
        {failed.length ? `FinalCheck：${failed.length} 项需要留意` : 'FinalCheck 验收通过'}
        <span>· {checks.length} 项检查{shots.length ? ` · ${shots.length} 张截图` : ''}</span>
        <ChevronDown className="chev" size={11} strokeWidth={2.2} aria-hidden />
      </button>
      <div className={`wb-fold ${open ? '' : 'closed'}`}>
        <div>
          <div className="wb-checks">
            <ul>
              {checks.map((check, index) => (
                <li key={`${check.name}-${index}`} className={check.ok ? '' : 'bad'}>
                  {check.ok ? <Check size={12} strokeWidth={2.4} aria-hidden /> : <CircleAlert size={12} strokeWidth={2.2} aria-hidden />}
                  <b>{checkLabel(check.name)}</b><span>{checkText(check)}</span>
                </li>
              ))}
            </ul>
            {shots.length > 0 && (
              <div className="shots">
                {shots.map((url) => (
                  <a key={url} href={url} target="_blank" rel="noopener noreferrer" className={/mobile/i.test(url) ? 'm' : ''}>
                    {open && <img src={url} alt={`${shotLabel(url)}验收截图`} loading="lazy" />}
                    <small>{shotLabel(url)}</small>
                  </a>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

/** 失败任务也把验收项列出来，用户能看到具体哪一项没过。 */
export function FailedChecks({ verification }: { verification?: Verification }): React.JSX.Element | null {
  const failed = (verification?.checks ?? []).filter((check) => !check.ok);
  if (!failed.length) return null;
  return (
    <div className="wb-checks standalone">
      <ul>
        {failed.map((check, index) => (
          <li key={`${check.name}-${index}`} className="bad">
            <CircleAlert size={12} strokeWidth={2.2} aria-hidden /><b>{checkLabel(check.name)}</b><span>{checkText(check)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function artifactFileName(url: string, fallback: string): string {
  const lastSegment = url.split('/').filter(Boolean).at(-1) ?? fallback;
  // 不合法的 %xx 会让 decodeURIComponent 抛错，回退到原始路径片段。
  try { return decodeURIComponent(lastSegment); } catch { return lastSegment; }
}

/** task.url 已经是 .pptx 文件本身 = 新 slides 任务；即使 files 元数据还没到也不该退回网页预览。 */
export function isPptxUrl(url: string): boolean {
  return /\.pptx(?:[?#]|$)/i.test(url);
}

/** files 元数据迟到时，从 task.url 推导 .pptx/.pdf 两个下载（同名规则，worker 保证）。 */
export function slideFilesFromUrl(url: string, fallbackName: string): TaskResultFile[] | undefined {
  if (!isPptxUrl(url)) return undefined;
  const pptxName = artifactFileName(url, fallbackName);
  const pdfUrl = url.replace(/\.pptx(?=[?#]|$)/i, '.pdf');
  return [
    { kind: 'pdf', name: pptxName.replace(/\.pptx$/i, '.pdf'), url: pdfUrl },
    { kind: 'pptx', name: pptxName, url },
  ];
}

/** 文件型产物用验收截图预览，下载始终指向原文件；slides 有 .pptx/.pdf 两个下载。 */
export function ArtifactCard({ type, title, url, onPreview, verification }: {
  type: TaskType; title: string; url: string; onPreview: () => void; verification?: Verification;
}): React.JSX.Element {
  const isOffice = isOfficeTaskType(type);
  const slideFiles = type === 'slides'
    ? (verification?.files?.length ? verification.files : slideFilesFromUrl(url, title))
    : undefined;
  const isSlidesFile = Boolean(slideFiles?.length);
  const isDownloadable = isOffice || isSlidesFile;
  const [unavailablePreview, setUnavailablePreview] = useState<string>();
  const previewUrl = officePreviewUrl(type, verification);
  const imageUrl = previewUrl === unavailablePreview ? undefined : previewUrl;
  const fileName = isSlidesFile
    ? slideFiles?.find((file) => file.kind === 'pptx')?.name ?? artifactFileName(url, title)
    : artifactFileName(url, title);
  const shown = isDownloadable ? fileName : url.replace(/^https?:\/\//, '');

  return (
    <div className="wb-art">
      <div className="wb-card glass-card">
        <div className={imageUrl ? 'top has-office-preview' : 'top'}>
          <div className="wb-thumb"><TypeIcon type={type} size={18} /></div>
          <div className="meta">
            <div className="nm" title={isDownloadable ? fileName : undefined}>{title}</div>
            {isSlidesFile ? (
              <span className="url">{shown}</span>
            ) : (
              <a className="url" href={url} download={isOffice ? fileName : undefined} target={isOffice ? undefined : '_blank'} rel="noopener noreferrer">
                {shown}
              </a>
            )}
          </div>
          {imageUrl && (
            <button
              type="button"
              className={type === 'xlsx' ? 'wb-office-shot sheet' : isSlidesFile ? 'wb-office-shot slide' : 'wb-office-shot'}
              aria-label={`放大预览：${fileName}`}
              title="放大预览"
              onClick={onPreview}
            >
              <img key={imageUrl} src={imageUrl} alt={`${taskTypeNames[type]}预览`} decoding="async" loading="lazy" onError={() => setUnavailablePreview(imageUrl)} />
              <span><Maximize2 size={15} aria-hidden /></span>
            </button>
          )}
          <div className="btns">
            {isSlidesFile ? (
              slideFiles?.map((file) => (
                <a
                  key={file.kind}
                  className={file.kind === 'pptx' ? 'btn-primary' : 'btn-ghost'}
                  href={file.url}
                  download={file.name}
                >
                  {file.kind === 'pptx' ? '下载 PPTX' : '下载 PDF'}
                </a>
              ))
            ) : isOffice ? (
              <a className="btn-primary" href={url} download={fileName}>下载</a>
            ) : (
              <>
                <button type="button" className="btn-ghost" onClick={onPreview}>预览</button>
                <a className="btn-primary" href={url} target="_blank" rel="noopener noreferrer">打开</a>
              </>
            )}
          </div>
        </div>
        <VerifyFooter verification={verification} />
      </div>
    </div>
  );
}

// ---------- 空态 ----------
export function EmptyState({ onPick }: { onPick: (kind: TemplateKind) => void }): React.JSX.Element {
  return (
    <div className="wb-empty msg-in">
      <LogoMark size={52} />
      <h2>有什么可以帮你？</h2>
      <p>直接聊就行。需要成品时，fcloud 会做出来并自己验收</p>
      <div className="wb-caps">
        {(Object.keys(KIND_META) as TemplateKind[]).map((kind) => (
          <button key={kind} type="button" className="wb-cap glass-row" onClick={() => onPick(kind)}>
            <span className="ci"><KindIcon kind={kind} /></span>
            <span><b>{KIND_META[kind].action}</b><small>{KIND_META[kind].ready ? `从模板开始 · ${KIND_META[kind].hint}` : KIND_META[kind].hint}</small></span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function KindIcon({ kind, size = 15 }: { kind: TemplateKind; size?: number }): React.JSX.Element {
  const Icon = kind === 'site' ? Globe : kind === 'slides' ? Presentation : kind === 'video' ? Clapperboard : kind === 'docx' ? FileText : Sheet;
  return <Icon size={size} strokeWidth={1.7} aria-hidden />;
}

/** 有真实封面就显示；没有封面或加载失败时，用配色和版式示意。 */
function Thumb({ template }: { template: Template }): React.JSX.Element {
  const [broken, setBroken] = useState(false);
  if (template.image && !broken) {
    return (
      <div className={`wb-tthumb shot${template.aspect === 'portrait' ? ' portrait' : ''}`} style={{ background: template.palette[0] }} aria-hidden>
        <img src={template.image} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} />
      </div>
    );
  }
  return <DrawnThumb template={template} />;
}

function DrawnThumb({ template }: { template: Template }): React.JSX.Element {
  const [bg, panel, accent, ink] = template.palette;
  const bar = (w: string, o = 0.8, h = 4): React.JSX.Element => <i style={{ width: w, height: h, background: ink, opacity: o }} />;
  return (
    <div className={`wb-tthumb l-${template.layout}`} style={{ background: bg, color: ink }} aria-hidden>
      {template.layout === 'sheet' ? (
        <div className="sheet">{Array.from({ length: 20 }, (_, i) => <i key={i} style={{ background: i < 4 ? accent : panel, opacity: i < 4 ? 0.85 : 1, borderColor: `${ink}22` }} />)}</div>
      ) : template.layout === 'doc' ? (
        <div className="doc" style={{ background: panel }}>{bar('46%', 0.9, 6)}<i style={{ width: '22%', height: 3, background: accent }} />{bar('92%', 0.25)}{bar('84%', 0.25)}{bar('88%', 0.25)}{bar('60%', 0.25)}</div>
      ) : template.layout === 'dash' ? (
        <div className="dash"><span style={{ background: panel }} /><div>{[0, 1, 2].map((i) => <span key={i} style={{ background: panel }}><i style={{ background: accent, width: `${40 + i * 15}%` }} /></span>)}<span className="wide" style={{ background: panel }}><svg viewBox="0 0 60 20" preserveAspectRatio="none"><path d="M0 16 L12 12 L24 14 L36 6 L48 9 L60 3" fill="none" stroke={accent} strokeWidth="2" /></svg></span></div></div>
      ) : template.layout === 'deck' ? (
        <div className="deck" style={{ background: panel }}>{bar('54%', 0.9, 7)}{bar('34%', 0.35)}<span style={{ background: accent }} /></div>
      ) : template.layout === 'grid' ? (
        <div className="grid">{bar('40%', 0.9, 6)}<div>{[0, 1, 2, 3, 4, 5].map((i) => <span key={i} style={{ background: i === 1 ? accent : panel, opacity: i === 1 ? 0.8 : 1 }} />)}</div></div>
      ) : template.layout === 'list' ? (
        <div className="list">{bar('60%', 0.9, 7)}{[0, 1, 2].map((i) => <div key={i}><span style={{ background: accent }} />{bar('70%', 0.3)}</div>)}</div>
      ) : template.layout === 'film' ? (
        // 视频模板的兜底示意（真封面加载失败时）：一帧画面 + 播放键
        <div className="film" style={{ background: panel }}>
          <span className="play" style={{ background: accent }}><i style={{ background: bg }} /></span>
          {bar('64%', 0.85, 6)}{bar('38%', 0.3)}
        </div>
      ) : (
        <div className={template.layout}>
          <div>{bar('70%', 0.92, 7)}{bar('50%', 0.35)}<span className="btn" style={{ background: accent }} /></div>
          <span className="art" style={{ background: panel }}><i style={{ background: accent }} /></span>
        </div>
      )}
    </div>
  );
}

export function TemplatePicker({ kind, onKind, onChoose, onClose }: {
  kind: TemplateKind;
  onKind: (kind: TemplateKind) => void;
  onChoose: (template: Template) => void;
  onClose: () => void;
}): React.JSX.Element {
  const ready = KIND_META[kind].ready;
  // issue #79：视频模板的演示片就地播放（<video controls>），不开新窗口、不嵌 iframe。
  const [watching, setWatching] = useState<Template | null>(null);
  // 换标签就收起播放器，免得停在一个跟当前标签无关的片子上
  useEffect(() => { setWatching(null); }, [kind]);
  return (
    <div className="wb-picker glass-pop" role="dialog" aria-label="选择模板">
      <div className="wb-picker-h">
        <div role="tablist" aria-label="产物类型">
          {(Object.keys(KIND_META) as TemplateKind[]).map((item) => (
            <button key={item} type="button" role="tab" aria-selected={item === kind} onClick={() => onKind(item)}>
              <KindIcon kind={item} size={14} />{KIND_META[item].label}
            </button>
          ))}
        </div>
        <button type="button" className="icon-btn" aria-label="关闭模板" onClick={onClose}><X size={15} aria-hidden /></button>
      </div>
      {!ready && <p className="wb-picker-note">{KIND_META[kind].label}还在接入中（#44），可以先看看模板；现在发送会按网页处理。</p>}
      {watching ? (
        <div className="wb-tvideo">
          <video
            key={watching.id} controls autoPlay loop playsInline muted preload="metadata"
            poster={watching.image} src={videoDemoSrc(watching.id)}
            aria-label={`演示：${watching.name}`}
          />
          <div className="wb-tvideo-f">
            <b>{watching.name}</b>
            <button type="button" className="wb-tback" onClick={() => setWatching(null)}>返回模板</button>
          </div>
        </div>
      ) : (
        <div className="wb-picker-grid" role="tabpanel">
          {templatesOf(kind).map((template) => (
            <div key={template.id} className="wb-tile">
              <button type="button" className="wb-tcard" onClick={() => onChoose(template)} disabled={!ready} aria-label={`使用模板：${template.name}`}>
                <Thumb template={template} />
                <b>{template.name}</b>
                <small>{template.desc}</small>
              </button>
              {template.demoUrl ? (
                <a className="wb-tdemo" href={template.demoUrl} target="_blank" rel="noopener noreferrer" aria-label={`看演示：${template.name}（新窗口）`}>
                  看演示 <span aria-hidden>↗</span>
                </a>
              ) : TEMPLATE_VIDEO_DEMOS.has(template.id) ? (
                <button type="button" className="wb-tdemo" onClick={() => setWatching(template)} aria-label={`看演示：${template.name}`}>
                  看演示 <span aria-hidden>▶</span>
                </button>
              ) : TEMPLATE_DEMOS.has(template.id) && (
                <a className="wb-tdemo" href={`/templates/${template.id}/`} target="_blank" rel="noopener noreferrer" aria-label={`看演示：${template.name}（新窗口）`}>
                  看演示 <span aria-hidden>↗</span>
                </a>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------- 输入框 ----------
/** 和桌面端一样不选模式：发什么由模型自己判断，要不要动手、做哪类产物（#43）。 */
export function Composer({ disabled, running, stopping, onSend, onStop, pickerRequest, incognito }: {
  disabled: boolean;
  running: boolean;
  stopping: boolean;
  onSend: (text: string, incognito?: boolean) => Promise<boolean>;
  onStop: () => void;
  /** 外部（空态卡片）要求打开模板选择器 */
  pickerRequest?: { kind: TemplateKind; n: number };
  /** issue #82：当前是否「无痕」模式（只在新建会话时可用，见 Workbench）。 */
  incognito?: { value: boolean; onChange: (next: boolean) => void };
}): React.JSX.Element {
  const [text, setText] = useState('');
  const [picker, setPicker] = useState<TemplateKind | null>(null);
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const wrap = useRef<HTMLDivElement>(null);

  const autosize = (): void => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  };
  useEffect(() => { if (pickerRequest) setPicker(pickerRequest.kind); }, [pickerRequest]);
  useEffect(() => {
    if (!picker) return;
    const close = (event: MouseEvent | KeyboardEvent): void => {
      if (event instanceof KeyboardEvent ? event.key === 'Escape' : !wrap.current?.contains(event.target as Node)) setPicker(null);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', close); };
  }, [picker]);

  function choose(template: Template): void {
    setPicker(null);
    setText(fullPrompt(template));
    requestAnimationFrame(() => {
      autosize();
      const el = ref.current;
      if (!el) return;
      el.focus();
      // 选中第一个 [变量]，用户直接打字替换
      const start = el.value.indexOf('[');
      const end = start >= 0 ? el.value.indexOf(']', start) : -1;
      if (start >= 0 && end > start) el.setSelectionRange(start, end + 1);
      el.scrollTop = 0;
    });
  }

  const stopMode = running;
  async function submit(): Promise<void> {
    if (stopMode) { onStop(); return; }
    const value = text.trim();
    if (!value || sending || disabled) return;
    setSending(true);
    setText('');
    requestAnimationFrame(autosize);
    const ok = await onSend(value, incognito?.value ?? false);
    setSending(false);
    if (!ok) { setText(value); requestAnimationFrame(autosize); }
    ref.current?.focus();
  }

  return (
    <div className="wb-composer glass-composer" ref={wrap}>
      {picker && <TemplatePicker kind={picker} onKind={setPicker} onChoose={choose} onClose={() => setPicker(null)} />}
      <textarea
        ref={ref} rows={1} aria-label="消息" value={text} disabled={disabled} enterKeyHint="send"
        placeholder="和 fcloud 聊聊，或说「帮我做一个…」"
        onChange={(event) => { setText(event.target.value); autosize(); }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            void submit();
          }
        }}
      />
      <div className="wb-tools">
        <button
          type="button" className={`wb-chip ${picker ? 'on' : ''}`} aria-haspopup="dialog" aria-expanded={Boolean(picker)}
          onClick={() => setPicker((v) => v ? null : 'site')}
        >
          <LayoutTemplate size={14} strokeWidth={1.8} aria-hidden />模板
        </button>
        {incognito && (
          <button
            type="button" className={`wb-chip ${incognito.value ? 'on' : ''}`}
            aria-pressed={incognito.value}
            title={incognito.value ? '无痕：这次对话不会读也不会写记忆，也不会被搜索到' : '无痕：这次对话不读写记忆、也不被搜索'}
            onClick={() => incognito.onChange(!incognito.value)}
          >
            <EyeOff size={14} strokeWidth={1.8} aria-hidden />无痕
          </button>
        )}
        <span className="sp" />
        <span className="wb-hint">Enter 发送 · Shift+Enter 换行</span>
        <button
          type="button" className="wb-send btn-primary" aria-label={stopMode ? (stopping ? '正在停止…' : '停止') : '发送'}
          disabled={stopMode ? stopping : disabled || sending || !text.trim()} onClick={() => void submit()}
        >
          {stopMode ? <Square size={11} fill="currentColor" aria-hidden /> : <ArrowUp size={15} strokeWidth={2.2} aria-hidden />}
        </button>
      </div>
    </div>
  );
}

// ---------- 预览 ----------
export interface PreviewItem { id: string; type: TaskType; url: string; title: string; imageUrl?: string; posterUrl?: string; files?: TaskResultFile[] }

export function PreviewPanel({ items, selected, onSelect, onClose }: {
  items: PreviewItem[];
  selected: PreviewItem | undefined;
  onSelect: (id: string) => void;
  onClose: () => void;
}): React.JSX.Element {
  const [unavailablePreview, setUnavailablePreview] = useState<string>();
  const imageUnavailable = Boolean(selected?.imageUrl && selected.imageUrl === unavailablePreview);
  const slideFiles = selected?.type === 'slides' ? selected.files : undefined;
  const isSlidesFile = Boolean(slideFiles?.length);
  const officeFileName = selected?.imageUrl && !isSlidesFile ? artifactFileName(selected.url, selected.title) : undefined;
  const slideFileName = slideFiles?.find((file) => file.kind === 'pptx')?.name;
  const header = slideFileName ?? officeFileName ?? selected?.url.replace(/^https?:\/\//, '') ?? '产物预览';
  return (
    <>
      <div className="wb-grab" />
      <div className="wb-pv-h">
        {items.length > 1 && selected ? (
          <select aria-label="选择预览产物" value={selected.id} onChange={(event) => onSelect(event.target.value)}>
            {items.map((item, index) => <option key={item.id} value={item.id}>{taskTypeNames[item.type]} · {index + 1}</option>)}
          </select>
        ) : null}
        <span className="u2" title={slideFileName ?? officeFileName}>{header}</span>
        {selected && !imageUnavailable && !isSlidesFile && (
          <a className="icon-btn" href={selected.imageUrl ?? selected.url} target="_blank" rel="noopener noreferrer" aria-label="新窗口打开">
            <ExternalLink size={14} aria-hidden />
          </a>
        )}
        <button type="button" className="icon-btn" aria-label="收起产物预览" onClick={onClose}><X size={15} aria-hidden /></button>
      </div>
      <div className="wb-pv-b">
        {!selected ? <p className="wb-pv-empty">任务完成后，成果会显示在这里</p>
          : selected.imageUrl
            ? imageUnavailable
              ? <p className="wb-pv-empty" role="status">预览图无法加载，可下载原文件查看。</p>
              : <div className="wb-office-preview" tabIndex={0} role="region" aria-label={`${taskTypeNames[selected.type]}预览图`}>
                <img key={selected.imageUrl} src={selected.imageUrl} alt={`${taskTypeNames[selected.type]}预览：${slideFileName ?? officeFileName}`} onError={() => setUnavailablePreview(selected.imageUrl)} />
              </div>
            : isSlidesFile
              ? <p className="wb-pv-empty" role="status">预览图无法加载，可下载 PPTX / PDF 查看。</p>
              : selected.type === 'video'
                ? <video key={selected.url} src={selected.url} poster={selected.posterUrl} controls preload="metadata" />
                : <iframe key={selected.url} src={selected.url} sandbox="allow-scripts" title={`${taskTypeNames[selected.type]}产物预览`} />}
      </div>
    </>
  );
}
