// 工作台的展示组件（#36）：照 FinalCheck 桌面端还原。设计稿 docs/design/workbench-prototype.html。
import { Fragment, isValidElement, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isOfficeTaskType, isTerminal, type AskOption } from '@fcloud/shared';
import type { Conversation, MemorySource, ProgressEvent, Task, TaskResultFile, TaskStatus, TaskType, TurnToolEvent } from '@fcloud/shared';
import {
  ArrowUp, Brain, Check, ChevronDown, CircleAlert, CircleCheck, CircleHelp, Clapperboard, Code, Copy, Download, Eye, EyeOff, ExternalLink, FileArchive, FileText,
  FilePlus, FolderOpen, Gamepad2, Globe, History, LayoutTemplate, Lightbulb, Maximize2, MoreHorizontal, Paperclip, PencilLine, Presentation, RotateCw, Search, ShieldCheck, Sheet, SquareTerminal, Trash2, Wrench, X,
} from 'lucide-react';
import { AttachmentStrip, MessageAttachments, type AttachmentSummary, type AttachmentView, type DraftAttachment } from './attachments.js';
import { MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, MAX_UPLOAD_TOTAL_BYTES, contentTypeForFile, isImageType, uploadErrorKey, uploadFile } from '../upload.js';
import type { UploadedAttachment } from '../upload.js';
import { hasMath, loadMath, mathLoaded, renderMarkdown } from './markdown.js';
import { fullPrompt, KIND_META, recentTemplates, rememberTemplate, searchTemplates, templateDesc, templateName, templatesOf, type Template, type TemplateKind } from './templates.js';
import { localizeServerText } from './server-text.js';
import { TEMPLATE_DEMOS, TEMPLATE_VIDEO_DEMOS, videoDemoSrc } from './template-demos.js';
import { localizedCover, localizedDemoUrl } from './template-demos-en.js';
import { applyTemplateFields, templateFields, type TemplateField } from './template-fields.js';
import type { ProgressConnection } from './progress.js';
import { planTimelineWindow } from './timeline-window.js';
import { queueLabel, useQueuePosition } from './queue-position.js';
import { ApiRequestError } from '../api.js';
import { translate, useI18n, type Lang, type MessageKey } from '../i18n.js';
import { Modal } from './dialog.js';
import type { SessionDot } from './session-dots.js';

// issue #44 引入 docx / xlsx 后 TaskType 有 6 个取值；这里只补名字让 Record<TaskType> 的
// 穷举成立（否则全仓 typecheck 失败）。**不是**恢复 #50 删掉的产物类型选择器。
export const taskTypeNames: Record<TaskType, string> = {
  site: '网站', slides: '幻灯片', video: '视频', review: '代码审查', docx: 'Word 文档', xlsx: 'Excel 表格',
};

const TASK_TYPE_KEYS: Record<TaskType, MessageKey> = {
  site: 'type.site', slides: 'type.slides', video: 'type.video', review: 'type.review', docx: 'type.docx', xlsx: 'type.xlsx',
};

export const taskTypeName = (type: TaskType, lang: Lang): string => translate(lang, TASK_TYPE_KEYS[type]);

const STATUS_KEYS: Record<TaskStatus, MessageKey> = {
  queued: 'status.queued', running: 'status.running', verifying: 'status.verifying',
  done: 'status.done', failed: 'status.failed', canceled: 'status.canceled',
};

export const statusName = (status: TaskStatus, lang: Lang): string => translate(lang, STATUS_KEYS[status]);

export const conversationName = (conversation: Conversation, lang: Lang = 'zh'): string =>
  conversation.title.trim() || translate(lang, 'wb.defaultConversation');

/**
 * 侧栏会话标题（2.8.0）：标题在挂载之后变化（后台自动命名 / 重命名）时，像 ChatGPT 一样逐字打出来；
 * 首次渲染和「减少动态效果」下直接显示。屏幕阅读器只读完整标题（打字中的半截用 aria-hidden 藏起来）。
 */
const SR_ONLY: React.CSSProperties = { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' };
function TypedTitle({ text }: { text: string }): React.JSX.Element {
  const [shown, setShown] = useState(text);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const chars = [...text];
    if (reduce || chars.length === 0) { setShown(text); return; }
    let i = 0;
    setShown('');
    const step = Math.max(18, Math.min(45, 600 / chars.length));
    const timer = setInterval(() => {
      i += 1;
      setShown(chars.slice(0, i).join(''));
      if (i >= chars.length) clearInterval(timer);
    }, step);
    return () => clearInterval(timer);
  }, [text]);
  const typing = shown !== text;
  return (
    <span className={`tt${typing ? ' typing' : ''}`}>
      {typing ? <><span aria-hidden>{shown}</span><span style={SR_ONLY}>{text}</span></> : text}
    </span>
  );
}

const kindText = (kind: TemplateKind, lang: Lang): { label: string; action: string; hint: string } => {
  const meta = KIND_META[kind];
  return lang === 'en'
    ? { label: meta.labelEn, action: meta.actionEn, hint: meta.hintEn }
    : { label: meta.label, action: meta.action, hint: meta.hint };
};

export function TypeIcon({ type, size = 15 }: { type: TaskType; size?: number }): React.JSX.Element {
  const Icon = type === 'site' ? Globe : type === 'slides' ? Presentation : type === 'video' ? Clapperboard : Code;
  return <Icon size={size} strokeWidth={1.7} aria-hidden />;
}

export function LogoMark({ size = 20 }: { size?: number }): React.JSX.Element {
  // 与 FinalCheck 官网 /favicon.svg 完全一致：圆角深底（竖向渐变 + 左上柔光 + 内描边）
  // + 鎏金渐变标志。注意 C 是「开口朝右」的弧、对勾落在开口里，不是封闭圆环。
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" aria-hidden="true">
      <defs>
        <linearGradient id="wb-lb" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#2a2a30" /><stop offset="1" stopColor="#151518" /></linearGradient>
        <linearGradient id="wb-la" gradientUnits="userSpaceOnUse" x1="130" y1="130" x2="440" y2="390">
          <stop offset="0" stopColor="#f0d29c" /><stop offset=".55" stopColor="#d9a95c" /><stop offset="1" stopColor="#b8843e" />
        </linearGradient>
        <radialGradient id="wb-lgl" cx="0.3" cy="0.15" r="0.9">
          <stop offset="0" stopColor="#ffffff" stopOpacity="0.10" /><stop offset="0.6" stopColor="#ffffff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#wb-lb)" />
      <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#wb-lgl)" />
      <rect x="17.5" y="17.5" width="477" height="477" rx="110.5" fill="none" stroke="#ffffff" strokeOpacity="0.09" strokeWidth="3" />
      <g fill="none" stroke="url(#wb-la)" strokeWidth="30" strokeLinecap="round" strokeLinejoin="round" transform="translate(-14 0)">
        {/* F */}
        <path d="M140 362 V196 q0 -44 44 -44 H226" />
        <path d="M140 258 H208" />
        {/* C：开口朝右，开口里放对勾 */}
        <path d="M392 200 A88 88 0 1 0 374 338" />
        <path d="M356 272 L384 300 L436 240" />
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

export function relTime(iso: string, now = Date.now(), lang: Lang = 'zh'): string {
  const min = (now - Date.parse(iso)) / 60_000;
  if (!Number.isFinite(min)) return '';
  if (min < 1) return translate(lang, 'time.justNow');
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
/** 重命名弹窗：预填并全选、200 字上限与计数、Enter 保存 / Esc 取消、IME 组字时不提交。 */
export function RenameDialog({ conversation, onCancel, onSave }: {
  conversation: Conversation;
  onCancel: () => void;
  onSave: (title: string) => Promise<void>;
}): React.JSX.Element {
  const { lang, t } = useI18n();
  const [draft, setDraft] = useState(() => conversationName(conversation, lang));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement | null>(null);
  const titleId = 'wb-rename-title';
  const hintId = 'wb-rename-hint';

  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const cancel = (): void => { if (!saving) onCancel(); };

  async function save(): Promise<void> {
    const title = draft.trim();
    if (!title) {
      setError(t('sessions.blankName'));
      input.current?.focus();
      return;
    }
    if (saving) return;
    if (title === conversationName(conversation, lang)) { onCancel(); return; }
    setSaving(true);
    setError(undefined);
    try {
      await onSave(title);
      onCancel();
    } catch (cause) {
      setError(cause instanceof ApiRequestError ? cause.message : t('sessions.renameFailed'));
      setSaving(false);
      input.current?.focus();
    }
  }

  return (
    <Modal titleId={titleId} descriptionId={hintId} onClose={cancel} className="wb-rename-dialog">
      <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <h2 id={titleId}>{t('sessions.renameTitle')}</h2>
        <p className="wb-dialog-desc" id={hintId}>{t('sessions.renameHint')}</p>
        <input
          ref={input} className="wb-dialog-input" value={draft} maxLength={200} disabled={saving}
          autoComplete="off" aria-label={t('sessions.renameInput')} aria-describedby={hintId}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            // 中文输入法组字时按 Enter 只是上屏，不能提交
            if (event.key === 'Enter') {
              event.preventDefault();
              if (!event.nativeEvent.isComposing && event.keyCode !== 229) void save();
            }
            if (event.key === 'Escape') { event.preventDefault(); cancel(); }
          }}
        />
        <div className="wb-dialog-meta">
          <span className="wb-dialog-count" aria-live="polite">{draft.length}/200</span>
        </div>
        {error && <p className="wb-dialog-error" role="alert">{error}</p>}
        <div className="wb-dialog-actions">
          <button type="button" className="wb-dialog-btn ghost" disabled={saving} onClick={cancel}>{t('common.cancel')}</button>
          <button type="submit" className="wb-dialog-btn primary" disabled={saving} aria-label={t('sessions.saveName')}>
            {saving ? t('sessions.saving') : t('common.save')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** 侧栏按时间分组（2.8.0，仿 ChatGPT）：按本地日历日算，不按 24 小时滚动。 */
export type ConversationGroup = 'today' | 'yesterday' | 'week' | 'month' | 'older';
const GROUP_KEYS: Record<ConversationGroup, MessageKey> = {
  today: 'wb.groupToday', yesterday: 'wb.groupYesterday', week: 'wb.groupWeek', month: 'wb.groupMonth', older: 'wb.groupOlder',
};
export function conversationGroup(iso: string, now = Date.now()): ConversationGroup {
  const day = (ms: number): number => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  const diff = Math.round((day(now) - day(Date.parse(iso))) / 86_400_000);
  if (diff <= 0) return 'today';
  if (diff === 1) return 'yesterday';
  if (diff <= 7) return 'week';
  if (diff <= 30) return 'month';
  return 'older';
}

const DOT_LABEL = { running: 'sessions.running', done: 'sessions.done', failed: 'sessions.failed' } as const;

export function SessionList({ conversations, selectedId, dotFor, busy, onSelect, onDelete, onRenameRequest }: {
  conversations: Conversation[];
  selectedId: string | null;
  /** 3.15.10：每个会话的状态点（金色 = 在工作，绿 = 做完没看，红 = 出问题没看）。 */
  dotFor: (conversation: Conversation) => SessionDot | null;
  busy: boolean;
  onSelect: (id: string) => void;
  onDelete: (conversation: Conversation) => void;
  onRenameRequest: (conversation: Conversation) => void;
}): React.JSX.Element {
  const { lang, t } = useI18n();
  const [menu, setMenu] = useState<string | null>(null);
  const now = Date.now();
  // 打开弹窗后菜单会消失；先把焦点放回这一行的「更多」，关闭弹窗时焦点有处可回
  const more = useRef(new Map<string, HTMLButtonElement>());

  // 点菜单外或按 Esc 收起更多菜单（触摸端也能正常收起）
  useEffect(() => {
    if (!menu) return;
    const onDown = (event: MouseEvent): void => {
      if (!(event.target instanceof Element) || !event.target.closest('.wb-row-menu, .wb-row-more')) setMenu(null);
    };
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') setMenu(null); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  if (conversations.length === 0) return <p className="wb-empty-list">{t('wb.emptyConversations')}</p>;
  const begin = (conversation: Conversation): void => {
    more.current.get(conversation.id)?.focus();
    setMenu(null);
    onRenameRequest(conversation);
  };
  const requestDelete = (conversation: Conversation): void => {
    more.current.get(conversation.id)?.focus();
    setMenu(null);
    onDelete(conversation);
  };
  return (
    <nav aria-label={t('sessions.aria')} style={{ display: 'contents' }}>
      <ul className="wb-list">
          {conversations.map((conversation, index) => {
            const on = conversation.id === selectedId;
            const dot = dotFor(conversation);
            const group = conversationGroup(conversation.updatedAt, now);
            const header = index === 0 || conversationGroup(conversations[index - 1]!.updatedAt, now) !== group;
            return (
              <Fragment key={conversation.id}>
              {header && <li className="wb-grp" role="presentation">{t(GROUP_KEYS[group])}</li>}
              <li className={`wb-row ${on ? 'on' : ''}${dot === 'running' ? ' running' : ''}`}>
                <button
                  type="button" aria-current={on ? 'page' : undefined}
                  onClick={() => onSelect(conversation.id)}
                  onDoubleClick={() => begin(conversation)}
                >
                  <span style={{ width: 12, flexShrink: 0, display: 'grid', placeItems: 'center' }}>
                    {dot && <span className={`wb-dot ${dot}`} role="img" aria-label={t(DOT_LABEL[dot])} title={t(DOT_LABEL[dot])} />}
                  </span>
                  <TypedTitle text={conversationName(conversation, lang)} />
                  <span className="tm">{relTime(conversation.updatedAt, Date.now(), lang)}</span>
                </button>
                <button
                  type="button" className="icon-btn wb-row-more" disabled={busy}
                  ref={(element) => {
                    if (element) more.current.set(conversation.id, element);
                    else more.current.delete(conversation.id);
                  }}
                  aria-label={t('sessions.moreAria', { name: conversationName(conversation, lang) })}
                  aria-haspopup="menu" aria-expanded={menu === conversation.id} title={t('sessions.more')}
                  onClick={() => setMenu((current) => current === conversation.id ? null : conversation.id)}
                >
                  <MoreHorizontal size={16} aria-hidden />
                </button>
                {menu === conversation.id && (
                  <ul className="wb-row-menu glass-pop" role="menu">
                    <li role="none">
                      <button
                        type="button" role="menuitem" aria-label={t('sessions.renameAria', { name: conversationName(conversation, lang) })}
                        onClick={() => begin(conversation)}
                      >
                        <PencilLine size={14} aria-hidden />{t('sessions.renameMenu')}
                      </button>
                    </li>
                    <li role="none">
                      <button
                        type="button" role="menuitem" className="danger" disabled={busy}
                        aria-label={t('sessions.deleteAria', { name: conversationName(conversation, lang) })}
                        onClick={() => requestDelete(conversation)}
                      >
                        <Trash2 size={14} aria-hidden />{t('sessions.deleteMenu')}
                      </button>
                    </li>
                  </ul>
                )}
              </li>
              </Fragment>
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
  const { t } = useI18n();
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
      setError(cause instanceof ApiRequestError ? cause.message : t('memory.deleteFailed'));
    } finally {
      setDeleting(null);
    }
  }

  return (
    <div className="wb-sources">
      <button type="button" className="src-chip" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Brain size={12} strokeWidth={2} aria-hidden />
        <span>{t('memory.used', { n: live })}</span>
        <ChevronDown className="chev" size={11} strokeWidth={2.2} aria-hidden />
      </button>
      {/* 删除失败时给一句人话，不吞错误（预审第 3 条） */}
      {error && <p className="wb-note bad" role="alert">{error}</p>}
      <div className={`wb-fold ${open ? '' : 'closed'}`}>
        <div>
          <ul className="src-list">
            {shownMemories.map((m) => (
              <li key={`m-${m.id}`} className={deleting === m.id ? 'busy' : undefined}>
                <span className="tag">{t('memory.tagMemory')}</span>
                <b>{m.topic}</b>
                {onDelete && (
                  <button
                    type="button" className="src-del" aria-label={t('memory.deleteAria', { topic: m.topic })} disabled={deleting === m.id}
                    onClick={() => void remove(m.id)}
                  >
                    <Trash2 size={11} aria-hidden />
                  </button>
                )}
              </li>
            ))}
            {chats.map((c) => (
              <li key={`c-${c.conversationId}`}>
                <span className="tag alt">{t('memory.tagChat')}</span>
                <span className="tt">{c.title || t('memory.unnamed')}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
});

/**
 * 3.20 human-in-the-loop：对话 agent 用 ask_user 提的选择题。一排横着的选项按钮，最后固定一个「自己输入」。
 * 点选项 = 把它当作下一条消息发出去；点「自己输入」= 把光标放进输入框。
 * 只在最后一条回复、且没有东西在跑时显示（回答过 / 对话往下走了就收起）。
 */
/**
 * 3.22 选择题卡片（human-in-the-loop）：问题 + 竖排选项（标题 + 一行说明）+ 底部直接输入。
 * 点选项或在输入框回车，都把文字当成下一条消息发出去。
 */
export function AskChoices({ question, options, onPick, disabled }: {
  question: string;
  options: AskOption[];
  onPick: (text: string) => void;
  disabled?: boolean;
}): React.JSX.Element {
  const { t } = useI18n();
  const [own, setOwn] = useState('');
  const titleId = useId();
  const submitOwn = (): void => {
    const text = own.trim();
    if (text === '' || disabled) return;
    onPick(text);
    setOwn('');
  };
  return (
    <section className="wb-askcard" role="group" aria-labelledby={titleId}>
      <div className="wb-askcard-head">
        <span className="wb-askcard-tag"><CircleHelp size={15} aria-hidden />{t('ask.needed')}</span>
        <span className="wb-askcard-hint">{t('ask.hint')}</span>
      </div>
      <div className="wb-askcard-q" id={titleId}>{question}</div>
      <div className="wb-askcard-opts">
        {options.map((option) => (
          <button key={option.label} type="button" className="wb-askcard-opt" disabled={disabled} onClick={() => onPick(option.label)}>
            <span className="wb-askcard-label">{option.label}</span>
            {option.description && <span className="wb-askcard-desc">{option.description}</span>}
          </button>
        ))}
      </div>
      <input
        className="wb-askcard-own" type="text" value={own} disabled={disabled}
        placeholder={t('ask.own')} aria-label={t('ask.own')} maxLength={2000}
        onChange={(e) => setOwn(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); submitOwn(); } }}
      />
    </section>
  );
}

/** Markdown → HTML；有公式时按需加载 KaTeX，加载完重新渲染一次（3.23）。 */
function useMarkdown(text: string): string {
  const needsMath = hasMath(text);
  const [mathReady, setMathReady] = useState(mathLoaded);
  useEffect(() => {
    if (!needsMath || mathReady) return;
    let alive = true;
    loadMath().then(() => { if (alive) setMathReady(true); }, () => {});
    return () => { alive = false; };
  }, [needsMath, mathReady]);
  return useMemo(() => (text ? renderMarkdown(text) : ''), [text, mathReady]);
}

export const AssistantText = memo(function AssistantText({ text, streaming, onRegenerate }: {
  text: string;
  streaming?: boolean;
  /** 2.9.0：最后一条回复可以「重新生成」（把上一条用户消息再发一次）。 */
  onRegenerate?: () => void;
}): React.JSX.Element {
  const { t } = useI18n();
  const html = useMarkdown(text);
  const [copied, setCopied] = useState(false);
  return (
    <section className="wb-a" aria-label={t('assistant.aria')}>
      <div className="md" dangerouslySetInnerHTML={{ __html: html }} />
      {streaming && <span className="wb-dots" aria-label={t('assistant.replying')}><i /><i /><i /></span>}
      {!streaming && text && (
        <div className="wb-a-acts">
          <button
            type="button" title={t('user.copy')} aria-label={t('assistant.copyAria')}
            onClick={() => { void navigator.clipboard?.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1200); }}
          >
            {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
          </button>
          {onRegenerate && (
            <button type="button" title={t('assistant.regenerate')} aria-label={t('assistant.regenerate')} onClick={onRegenerate}>
              <RotateCw size={13} aria-hidden />
            </button>
          )}
        </div>
      )}
    </section>
  );
});

// ---------- 用户消息 ----------
export const UserBubble = memo(function UserBubble({ text, pending, attachments, attachmentsStatus, onEdit }: {
  text: string;
  /** 2.9.0：编辑后重新发送（只给最后一条用户消息、且当前没有在跑的回合）。返回 false 表示没发出去，保持编辑态。 */
  onEdit?: (text: string) => Promise<boolean>;
  pending?: boolean;
  /** 2026-12：这条消息带的附件（图片缩略图 / 文件名 + 大小）。 */
  attachments?: AttachmentView[];
  /** 附件元数据还没到 / 加载失败。 */
  attachmentsStatus?: 'loading' | 'error';
}): React.JSX.Element {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  // 2.8.0：模板发出的长提示词默认折叠成几行，点「展开全文」再看
  const long = text.length > 360 || text.split('\n').length > 9;
  const [expanded, setExpanded] = useState(false);
  const clamped = long && !expanded;
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const fit = (): void => {
    const el = editRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  };
  useLayoutEffect(() => {
    if (editing === null) return;
    fit();
  }, [editing]);
  const startEdit = (): void => {
    setEditing(text);
    requestAnimationFrame(() => {
      const el = editRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    });
  };
  const commit = async (): Promise<void> => {
    if (!onEdit || editing === null || saving) return;
    const next = editing.trim();
    if (!next) return;
    setSaving(true);
    const ok = await onEdit(next);
    setSaving(false);
    if (ok) setEditing(null);
  };
  if (editing !== null) {
    return (
      <div className="wb-u editing" aria-label={t('user.aria')}>
        <div className="wb-u-edit glass-bubble">
          <textarea
            ref={editRef} value={editing} aria-label={t('user.editAria')} disabled={saving}
            onChange={(event) => { setEditing(event.target.value); fit(); }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') { event.preventDefault(); setEditing(null); }
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); void commit(); }
            }}
          />
          <div className="row">
            <span className="hint">{t('user.editHint')}</span>
            <button type="button" className="btn-ghost" onClick={() => setEditing(null)} disabled={saving}>{t('common.cancel')}</button>
            <button type="button" className="btn-primary" onClick={() => void commit()} disabled={saving || !editing.trim()}>{t('user.resend')}</button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className={`wb-u ${pending ? 'pending' : ''} ${attachments?.length ? 'has-atts' : ''}`} aria-label={t('user.aria')}>
      {text && (
        <div className={`b glass-bubble${clamped ? ' clamped' : ''}`}>{text}</div>
      )}
      {text && long && (
        <button type="button" className="wb-u-more" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {expanded ? t('user.less') : t('user.more')}<ChevronDown size={12} strokeWidth={2.2} aria-hidden />
        </button>
      )}
      {attachments && attachments.length > 0 && (
        <MessageAttachments items={attachments} status={attachmentsStatus} pending={pending} />
      )}
      {!pending && text && (
        <div className="acts">
          <button
            type="button" title={t('user.copy')} aria-label={t('user.copyAria')}
            onClick={() => {
              void navigator.clipboard?.writeText(text);
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            }}
          >
            {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
          </button>
          {onEdit && (
            <button type="button" title={t('user.edit')} aria-label={t('user.editAria')} onClick={startEdit}>
              <PencilLine size={13} aria-hidden />
            </button>
          )}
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

/** 对话里的工具名 → 给人看的名字（3.14.2：以前直接显示 remember / forget）。 */
const CHAT_TOOL_LABELS: Record<string, Record<Lang, string>> = {
  remember: { zh: '记住', en: 'Remembered' },
  forget: { zh: '忘掉', en: 'Forgot' },
  search_past_chats: { zh: '搜索过往对话', en: 'Searched past chats' },
};

const THINKING = /^第 \d+ 轮：思考中$/;
const CALLING = /^调用工具 /;
const WRITING = /^生成工具调用 /;

function buildEntries(events: readonly (ProgressEvent | TurnToolEvent)[], lang: Lang): Entry[] {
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

const EntryRow = memo(function EntryRow({ entry, live, old, toggle, flash }: {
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

function TimelinePager({ window, setPage }: { window: ReturnType<typeof planTimelineWindow>; setPage: (page: number | null) => void }): React.JSX.Element | null {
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

// ---------- 成果卡 ----------
/** FinalCheck 验收结果（worker #40 写进 task_result.checks；老任务没有）。 */
export interface CheckItem { name: string; ok: boolean; detail?: string; summary?: string }
export interface Verification {
  checks: CheckItem[];
  screenshots: string[];
  /** slides 新任务：.pptx / .pdf 两个下载文件；老任务没有。 */
  files?: TaskResultFile[];
}

/**
 * 3.13 多文件交付：docx / xlsx 任务的全部交付文件（不含 zip 打包）。
 * 只有 ≥ 2 个时返回列表；单文件 / 老任务返回 undefined，卡片保持原样。
 */
export function deliveredFiles(type: TaskType, verification?: Verification): TaskResultFile[] | undefined {
  if (!isOfficeTaskType(type)) return undefined;
  const files = (verification?.files ?? []).filter((file) => file.kind !== 'zip');
  return files.length > 1 ? files : undefined;
}

/** 「全部下载」zip（只有多文件任务才有）。 */
export function bundleFile(verification?: Verification): TaskResultFile | undefined {
  return verification?.files?.find((file) => file.kind === 'zip');
}

export function formatBytes(size: number | undefined): string {
  if (size === undefined || !Number.isFinite(size)) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

const baseName = (name: string): string => name.split('/').at(-1) ?? name;

/** 文件型任务用验收截图做卡片预览；老 slides 任务（没有 files）继续走 iframe。 */
export function officePreviewUrl(type: TaskType, verification?: Verification): string | undefined {
  if (isOfficeTaskType(type)) return verification?.screenshots[0];
  if (type === 'slides' && verification?.files?.length) return verification?.screenshots[0];
  return undefined;
}

const CHECK_NAMES: Array<[RegExp, MessageKey]> = [
  [/^verify\.infra/, 'check.auto'],
  [/^verify\.slides\.open/, 'check.file'],
  [/^verify\.slides\.pages/, 'check.pages'],
  [/^verify\.slides\.blank/, 'check.blank'],
  [/^verify\.slides\.font/, 'check.font'],
  [/^verify\.slides\.aspect/, 'check.layout'],
  [/^verify\.slides\.pdf/, 'check.pdf'],
  [/^verify\.slides\.preview/, 'check.preview'],
  [/desktop/, 'check.desktop'], [/mobile/, 'check.mobile'], [/links?/, 'check.links'], [/video/, 'check.video'],
];
const checkLabel = (name: string, lang: Lang): string =>
  translate(lang, CHECK_NAMES.find(([re]) => re.test(name))?.[1] ?? 'check.default');
const checkText = (check: CheckItem): string => check.detail ?? check.summary ?? check.name;
const shotLabel = (url: string, lang: Lang): string => translate(lang, /mobile/i.test(url) ? 'shot.mobile' : /desktop/i.test(url) ? 'shot.desktop' : 'shot.default');

function VerifyFooter({ verification }: { verification?: Verification }): React.JSX.Element {
  const { lang, t } = useI18n();
  const [open, setOpen] = useState(false);
  const checks = verification?.checks ?? [];
  const shots = verification?.screenshots ?? [];
  if (checks.length === 0 && shots.length === 0) {
    return <div className="ok neutral"><Check size={13} strokeWidth={2.2} aria-hidden />{t('artifact.live')}<span>· {t('artifact.generated')}</span></div>;
  }
  const failed = checks.filter((check) => !check.ok);
  return (
    <>
      <button type="button" className={`ok ${failed.length ? 'warn' : ''}`} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {failed.length ? <CircleAlert size={13} strokeWidth={2.2} aria-hidden /> : <Check size={13} strokeWidth={2.2} aria-hidden />}
        {failed.length ? t('artifact.warn', { n: failed.length }) : t('artifact.pass')}
        <span>· {t('artifact.checks', { n: checks.length })}{shots.length ? ` · ${t('artifact.shots', { n: shots.length })}` : ''}</span>
        <ChevronDown className="chev" size={11} strokeWidth={2.2} aria-hidden />
      </button>
      <div className={`wb-fold ${open ? '' : 'closed'}`}>
        <div>
          <div className="wb-checks">
            <ul>
              {checks.map((check, index) => (
                <li key={`${check.name}-${index}`} className={check.ok ? '' : 'bad'}>
                  {check.ok ? <Check size={12} strokeWidth={2.4} aria-hidden /> : <CircleAlert size={12} strokeWidth={2.2} aria-hidden />}
                  <b>{checkLabel(check.name, lang)}</b><span>{checkText(check)}</span>
                </li>
              ))}
            </ul>
            {shots.length > 0 && (
              <div className="shots">
                {shots.map((url) => (
                  <a key={url} href={url} target="_blank" rel="noopener noreferrer" className={/mobile/i.test(url) ? 'm' : ''}>
                    {open && <img src={url} alt={t('shot.alt', { label: shotLabel(url, lang) })} loading="lazy" />}
                    <small>{shotLabel(url, lang)}</small>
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
  const { lang } = useI18n();
  const failed = (verification?.checks ?? []).filter((check) => !check.ok);
  if (!failed.length) return null;
  return (
    <div className="wb-checks standalone">
      <ul>
        {failed.map((check, index) => (
          <li key={`${check.name}-${index}`} className="bad">
            <CircleAlert size={12} strokeWidth={2.2} aria-hidden /><b>{checkLabel(check.name, lang)}</b><span>{checkText(check)}</span>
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

function FileKindIcon({ kind, size = 15 }: { kind: TaskResultFile['kind']; size?: number }): React.JSX.Element {
  const Icon = kind === 'xlsx' || kind === 'csv' ? Sheet : kind === 'pptx' ? Presentation : kind === 'zip' ? FileArchive : FileText;
  return <Icon size={size} strokeWidth={1.7} aria-hidden />;
}

/**
 * 3.13：一个任务交付了多个文件（例如 3 份实验报告）。以前卡片只显示 / 下载第一个；
 * 现在列出全部：点一行切换上方预览图，眼睛按钮在右侧面板放大，下载按钮单独下载；另有「全部下载」zip。
 */
function MultiFileCard({ type, title, files, bundle, verification, onPreview }: {
  type: TaskType; title: string; files: TaskResultFile[]; bundle?: TaskResultFile; verification?: Verification;
  onPreview: (file?: string) => void;
}): React.JSX.Element {
  const { lang, t } = useI18n();
  const [active, setActive] = useState(0);
  const [broken, setBroken] = useState<string[]>([]);
  const current = files[Math.min(active, files.length - 1)]!;
  const imageUrl = current.preview && !broken.includes(current.preview) ? current.preview : undefined;
  return (
    <div className="wb-art">
      <div className="wb-card glass-card">
        <div className="top has-office-preview">
          <div className="wb-thumb"><TypeIcon type={type} size={18} /></div>
          <div className="meta">
            <div className="nm">{title}</div>
            <span className="url" title={baseName(current.name)}>{t('artifact.fileCount', { n: files.length })} · {baseName(current.name)}</span>
          </div>
          {imageUrl ? (
            <button
              type="button"
              className={type === 'xlsx' ? 'wb-office-shot sheet' : 'wb-office-shot'}
              aria-label={t('artifact.zoomAria', { file: baseName(current.name) })}
              title={t('artifact.zoomTitle')}
              onClick={() => onPreview(current.name)}
            >
              <img key={imageUrl} src={imageUrl} alt={t('artifact.previewAlt', { type: taskTypeName(type, lang) })} decoding="async" loading="lazy" onError={() => setBroken((list) => [...list, imageUrl])} />
              <span><Maximize2 size={15} aria-hidden /></span>
            </button>
          ) : null}
          <div className="btns">
            {bundle && (
              <a className="btn-ghost" href={bundle.url} download={bundle.name} title={t('artifact.downloadAllTitle', { n: files.length })}>
                <FileArchive size={14} aria-hidden />{t('artifact.downloadAll')}
              </a>
            )}
            <a className="btn-primary" href={current.url} download={baseName(current.name)}>{t('artifact.download')}</a>
          </div>
        </div>
        <ul className="wb-files" aria-label={t('artifact.filesAria')}>
          {files.map((file, index) => {
            const name = baseName(file.name);
            return (
              <li key={file.url} className={index === active ? 'on' : ''}>
                <button type="button" className="pick" aria-pressed={index === active} aria-label={t('artifact.showFile', { file: name })} onClick={() => setActive(index)}>
                  <FileKindIcon kind={file.kind} />
                  <span className="fn" title={file.name}>{name}</span>
                  {file.size !== undefined && <small>{formatBytes(file.size)}</small>}
                </button>
                {file.preview && (
                  <button type="button" className="icon-btn" aria-label={t('artifact.previewFile', { file: name })} title={t('artifact.preview')} onClick={() => { setActive(index); onPreview(file.name); }}>
                    <Eye size={14} aria-hidden />
                  </button>
                )}
                <a className="icon-btn" href={file.url} download={name} aria-label={t('artifact.downloadFile', { file: name })} title={t('artifact.download')}>
                  <Download size={14} aria-hidden />
                </a>
              </li>
            );
          })}
        </ul>
        <VerifyFooter verification={verification} />
      </div>
    </div>
  );
}

/** 文件型产物用验收截图预览，下载始终指向原文件；slides 有 .pptx/.pdf 两个下载。 */
export function ArtifactCard({ type, title, url, onPreview, verification }: {
  type: TaskType; title: string; url: string; onPreview: (file?: string) => void; verification?: Verification;
}): React.JSX.Element {
  const multi = deliveredFiles(type, verification);
  if (multi) return <MultiFileCard type={type} title={title} files={multi} bundle={bundleFile(verification)} verification={verification} onPreview={onPreview} />;
  return <SingleArtifactCard type={type} title={title} url={url} onPreview={() => onPreview()} verification={verification} />;
}

function SingleArtifactCard({ type, title, url, onPreview, verification }: {
  type: TaskType; title: string; url: string; onPreview: () => void; verification?: Verification;
}): React.JSX.Element {
  const { lang, t } = useI18n();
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
              aria-label={t('artifact.zoomAria', { file: fileName })}
              title={t('artifact.zoomTitle')}
              onClick={onPreview}
            >
              <img key={imageUrl} src={imageUrl} alt={t('artifact.previewAlt', { type: taskTypeName(type, lang) })} decoding="async" loading="lazy" onError={() => setUnavailablePreview(imageUrl)} />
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
                  {file.kind === 'pptx' ? t('artifact.downloadPptx') : t('artifact.downloadPdf')}
                </a>
              ))
            ) : isOffice ? (
              <a className="btn-primary" href={url} download={fileName}>{t('artifact.download')}</a>
            ) : (
              <>
                <button type="button" className="btn-ghost" onClick={onPreview}>{t('artifact.preview')}</button>
                <a className="btn-primary" href={url} target="_blank" rel="noopener noreferrer">{t('artifact.open')}</a>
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
  const { lang, t } = useI18n();
  return (
    <div className="wb-empty msg-in">
      {/* 3.15.3：首页重做——Logo 带金色光晕，五张卡一行排开（窄屏 3+2 / 两列），不再剩一张落单 */}
      <div className="wb-empty-mark"><LogoMark size={56} /></div>
      <h2>{t('empty.title')}</h2>
      <p>{t('empty.desc')}</p>
      <div className="wb-caps">
        {(Object.keys(KIND_META) as TemplateKind[]).map((kind) => {
          const meta = kindText(kind, lang);
          return (
            <button key={kind} type="button" className="wb-cap glass-row" data-kind={kind} onClick={() => onPick(kind)}>
              <span className="ci"><KindIcon kind={kind} size={18} /></span>
              <b>{meta.action}</b>
              <small>{meta.hint}</small>
            </button>
          );
        })}
      </div>
      <p className="wb-caps-note">{t('empty.pickNote')}</p>
    </div>
  );
}

export function KindIcon({ kind, size = 15 }: { kind: TemplateKind; size?: number }): React.JSX.Element {
  const Icon = kind === 'site' ? Globe : kind === 'game' ? Gamepad2 : kind === 'slides' ? Presentation : kind === 'video' ? Clapperboard : kind === 'docx' ? FileText : Sheet;
  return <Icon size={size} strokeWidth={1.7} aria-hidden />;
}

/** 有真实封面就显示；没有封面或加载失败时，用配色和版式示意。 */
function Thumb({ template }: { template: Template }): React.JSX.Element {
  const { lang } = useI18n();
  const [broken, setBroken] = useState(false);
  if (template.image && !broken) {
    return (
      <div className={`wb-tthumb shot${template.aspect === 'portrait' ? ' portrait' : ''}`} style={{ background: template.palette[0] }} aria-hidden>
        <img src={localizedCover(template.image, lang)} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} />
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
  const { lang, t } = useI18n();
  const ready = KIND_META[kind].ready;
  // issue #79：视频模板的演示片就地播放（<video controls>），不开新窗口、不嵌 iframe。
  const [watching, setWatching] = useState<Template | null>(null);
  // 2.9.0：搜索（跨全部类型）+「最近」标签（localStorage，只在有记录时出现）
  const [query, setQuery] = useState('');
  const [recent] = useState(recentTemplates);
  const [showRecent, setShowRecent] = useState(false);
  const searching = query.trim() !== '';
  const list = searching ? searchTemplates(query) : showRecent ? recent : templatesOf(kind);
  // 换标签就收起播放器，免得停在一个跟当前标签无关的片子上
  useEffect(() => { setWatching(null); }, [kind, showRecent]);
  return (
    <div className="wb-picker glass-pop" role="dialog" aria-label={t('templates.dialog')}>
      <div className="wb-picker-h">
        <div role="tablist" aria-label={t('templates.kindsAria')}>
          {recent.length > 0 && (
            <button type="button" role="tab" aria-selected={!searching && showRecent} onClick={() => { setQuery(''); setShowRecent(true); }}>
              <History size={14} strokeWidth={1.8} aria-hidden />{t('templates.recent')}
            </button>
          )}
          {(Object.keys(KIND_META) as TemplateKind[]).map((item) => (
            <button key={item} type="button" role="tab" aria-selected={!searching && !showRecent && item === kind} onClick={() => { setQuery(''); setShowRecent(false); onKind(item); }}>
              <KindIcon kind={item} size={14} />{kindText(item, lang).label}
            </button>
          ))}
        </div>
        <label className="wb-tsearch">
          <Search size={14} strokeWidth={1.9} aria-hidden />
          <input
            type="search" value={query} placeholder={t('templates.search')} aria-label={t('templates.search')}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Escape' && query) { event.stopPropagation(); setQuery(''); } }}
          />
        </label>
        <button type="button" className="icon-btn" aria-label={t('templates.close')} onClick={onClose}><X size={15} aria-hidden /></button>
      </div>
      {!ready && <p className="wb-picker-note">{t('templates.soon', { label: kindText(kind, lang).label })}</p>}
      {watching ? (
        <div className="wb-tvideo">
          <video
            key={watching.id} controls autoPlay loop playsInline muted preload="metadata"
            poster={watching.image} src={videoDemoSrc(watching.id)}
            aria-label={t('templates.videoAria', { name: templateName(watching, lang) })}
          />
          <div className="wb-tvideo-f">
            <b>{templateName(watching, lang)}</b>
            <button type="button" className="wb-tback" onClick={() => setWatching(null)}>{t('templates.back')}</button>
          </div>
        </div>
      ) : (
        <div className="wb-picker-grid" role="tabpanel">
          {searching && list.length === 0 && <p className="wb-picker-empty">{t('templates.noMatch', { q: query.trim() })}</p>}
          {list.map((template) => (
            <div key={template.id} className="wb-tile">
              <button type="button" className="wb-tcard" onClick={() => onChoose(template)} disabled={!ready} aria-label={t('templates.useAria', { name: templateName(template, lang) })}>
                <Thumb template={template} />
                <b>{templateName(template, lang)}</b>
                <small>{templateDesc(template, lang)}</small>
              </button>
              {template.demoUrl ? (
                <a className="wb-tdemo" href={localizedDemoUrl(template.demoUrl, lang)} target="_blank" rel="noopener noreferrer" aria-label={t('templates.demoNew', { name: templateName(template, lang) })}>
                  {t('templates.demo')} <span aria-hidden>↗</span>
                </a>
              ) : TEMPLATE_VIDEO_DEMOS.has(template.id) ? (
                <button type="button" className="wb-tdemo" onClick={() => setWatching(template)} aria-label={t('templates.demoVideo', { name: templateName(template, lang) })}>
                  {t('templates.demo')} <span aria-hidden>▶</span>
                </button>
              ) : TEMPLATE_DEMOS.has(template.id) && (
                <a className="wb-tdemo" href={localizedDemoUrl(`/templates/${template.id}/`, lang)} target="_blank" rel="noopener noreferrer" aria-label={t('templates.demoNew', { name: templateName(template, lang) })}>
                  {t('templates.demo')} <span aria-hidden>↗</span>
                </a>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------- 模板填写卡（2.8.0） ----------
interface TemplateDraft { template: Template; values: Record<string, string> }

/**
 * 选了模板后在输入框上方显示的卡片：模板名 + 各个 [变量] 的输入项。
 * 留空的变量由模型合理设定；「编辑完整提示词」退回旧的纯文本方式。
 */
function TemplateDraftCard({ draft, fields, onChange, onRemove, onExpand, firstRef }: {
  draft: TemplateDraft;
  fields: TemplateField[];
  onChange: (key: string, value: string) => void;
  onRemove: () => void;
  onExpand: () => void;
  firstRef: React.RefObject<HTMLInputElement | null>;
}): React.JSX.Element {
  const { lang, t } = useI18n();
  const { template, values } = draft;
  const filled = fields.filter((field) => values[field.key]?.trim()).length;
  return (
    <div className="wb-tdraft" role="group" aria-label={t('tplDraft.aria', { name: templateName(template, lang) })}>
      <div className="wb-tdraft-h">
        <span className="ic"><Thumb template={template} /></span>
        <span className="nm">
          <b>{templateName(template, lang)}</b>
          <small><KindIcon kind={template.kind} size={11} />{kindText(template.kind, lang).label}{fields.length > 0 && <> · {t('tplDraft.progress', { n: filled, total: fields.length })}</>}</small>
        </span>
        <button type="button" className="wb-tdraft-link" onClick={onExpand}>{t('tplDraft.expand')}</button>
        <button type="button" className="icon-btn" aria-label={t('tplDraft.remove')} title={t('tplDraft.remove')} onClick={onRemove}><X size={14} aria-hidden /></button>
      </div>
      {fields.length > 0 && (
        <div className="wb-tdraft-f">
          {fields.map((field, index) => (
            <label key={field.key}>
              <span>{field.label}</span>
              <input
                ref={index === 0 ? firstRef : undefined} type="text" value={values[field.key] ?? ''}
                placeholder={field.example ? t('tplDraft.example', { text: field.example }) : t('tplDraft.blank')}
                onChange={(event) => onChange(field.key, event.target.value)}
                onKeyDown={(event) => {
                  // Enter 跳到下一项；最后一项跳回正文输入框（再按 Enter 发送）
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  const inputs = [...(event.currentTarget.closest('.wb-composer')?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('.wb-tdraft-f input, textarea') ?? [])];
                  inputs[inputs.indexOf(event.currentTarget) + 1]?.focus({ preventScroll: true });
                }}
              />
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------- 输入框 ----------
/** 和桌面端一样不选模式：发什么由模型自己判断，要不要动手、做哪类产物（#43）。 */
export function Composer({ disabled, running, stopping, onSend, onStop, pickerRequest, incognito, upload = uploadFile }: {
  disabled: boolean;
  running: boolean;
  stopping: boolean;
  /** 2026-12：第二个参数带上这次要发的附件 uploadIds（没有附件时不带）。 */
  onSend: (text: string, options?: { incognito?: boolean; uploadIds?: string[]; files?: AttachmentSummary[] }) => Promise<boolean>;
  onStop: () => void;
  /** 外部（空态卡片）要求打开模板选择器 */
  pickerRequest?: { kind: TemplateKind; n: number };
  /** issue #82：当前是否「无痕」模式（只在新建会话时可用，见 Workbench）。 */
  incognito?: { value: boolean; onChange: (next: boolean) => void };
  /** 注入口（单测用）：默认 uploadFile = 预签名 + PUT 直传对象存储。 */
  upload?: (file: File) => Promise<UploadedAttachment>;
}): React.JSX.Element {
  const { lang, t } = useI18n();
  const [text, setText] = useState('');
  const [picker, setPicker] = useState<TemplateKind | null>(null);
  const [draft, setDraft] = useState<TemplateDraft | null>(null);
  const draftFields = useMemo(() => draft ? templateFields(fullPrompt(draft.template, lang)) : [], [draft?.template, lang]);
  const firstField = useRef<HTMLInputElement>(null);
  const [sending, setSending] = useState(false);
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [notice, setNotice] = useState<{ key: MessageKey; vars?: Record<string, string | number> }>();
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // 附件列表的最新值：粘贴 / 拖拽可能在一帧内连着触发，用 state 闭包会读到旧长度。
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  // 原始 File 与预览 object URL 不放进渲染数据：重试要 File，卸载要 revoke。
  const originals = useRef(new Map<string, File>());
  const previews = useRef(new Set<string>());
  const nextId = useRef(0);
  const alive = useRef(true);
  const dragDepth = useRef(0);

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
  // 卸载时把 object URL 全部释放（StrictMode 下会挂载两次，所以 alive 复位）。
  useEffect(() => {
    alive.current = true;
    const live = previews.current;
    const originalsRef = originals.current;
    return () => {
      alive.current = false;
      for (const url of live) if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
      live.clear();
      originalsRef.clear();
    };
  }, []);

  function releasePreview(url?: string): void {
    if (!url) return;
    previews.current.delete(url);
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
  }

  function clearAttachments(): void {
    for (const url of previews.current) if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
    previews.current.clear();
    originals.current.clear();
    setAttachments([]);
  }

  async function startUpload(id: string, file: File): Promise<void> {
    try {
      const result = await upload(file);
      if (!alive.current) return;
      // 已经传成功，原件不需要再留着（只有失败重试才要 File）
      originals.current.delete(id);
      setAttachments((current) => current.map((item) => item.id === id ? {
        ...item, status: 'ready', uploadId: result.uploadId,
        name: result.name, size: result.size, contentType: result.contentType,
      } : item));
    } catch (error) {
      if (!alive.current) return;
      const errorKey = uploadErrorKey(error);
      setAttachments((current) => current.map((item) => item.id === id ? {
        ...item, status: 'error', errorKey,
        // 类型 / 体积问题重试也没用，只提供移除
        retryable: errorKey !== 'attach.unsupported' && errorKey !== 'attach.tooLarge' && errorKey !== 'attach.totalTooLarge',
      } : item));
    }
  }

  function addFiles(files: File[]): void {
    if (disabled) return;
    const list = files.filter((file) => file && typeof file.size === 'number');
    if (!list.length) return;
    setNotice(undefined);
    const room = Math.max(0, MAX_ATTACHMENTS - attachmentsRef.current.length);
    if (list.length > room) setNotice({ key: 'attach.tooMany', vars: { n: MAX_ATTACHMENTS } });
    const accepted = room > 0 ? list.slice(0, room) : [];
    const drafts: DraftAttachment[] = [];
    const toUpload: Array<{ id: string; file: File }> = [];
    // 3.14.2：一条消息的附件加起来不超过 MAX_UPLOAD_TOTAL_BYTES（已经失败的不算）。
    let total = attachmentsRef.current.filter((a) => a.status !== 'error').reduce((sum, a) => sum + a.size, 0);
    for (const file of accepted) {
      nextId.current += 1;
      const id = `att-${nextId.current}`;
      const contentType = contentTypeForFile(file);
      const singleTooLarge = file.size > MAX_UPLOAD_BYTES;
      const totalTooLarge = !singleTooLarge && total + file.size > MAX_UPLOAD_TOTAL_BYTES;
      const tooLarge = singleTooLarge || totalTooLarge;
      if (!tooLarge) total += file.size;
      let preview: string | undefined;
      if (isImageType(contentType) && typeof URL.createObjectURL === 'function') {
        preview = URL.createObjectURL(file);
        previews.current.add(preview);
      }
      const draft: DraftAttachment = {
        id,
        name: file.name || 'screenshot.png',
        size: file.size,
        contentType,
        status: tooLarge ? 'error' : 'uploading',
        ...(preview ? { preview } : {}),
        ...(tooLarge ? {
          errorKey: totalTooLarge ? 'attach.totalTooLarge' as const : 'attach.tooLarge' as const,
          errorVars: { n: (totalTooLarge ? MAX_UPLOAD_TOTAL_BYTES : MAX_UPLOAD_BYTES) / 1024 / 1024 },
          retryable: false,
        } : {}),
      };
      drafts.push(draft);
      originals.current.set(id, file);
      if (!tooLarge) toUpload.push({ id, file });
    }
    if (drafts.length) setAttachments((current) => [...current, ...drafts]);
    for (const entry of toUpload) void startUpload(entry.id, entry.file);
  }

  function removeAttachment(id: string): void {
    const target = attachmentsRef.current.find((item) => item.id === id);
    releasePreview(target?.preview);
    originals.current.delete(id);
    setAttachments((current) => current.filter((item) => item.id !== id));
    setNotice(undefined);
  }

  function retryAttachment(id: string): void {
    const file = originals.current.get(id);
    if (!file) return;
    setAttachments((current) => current.map((item) => item.id === id ? {
      ...item, status: 'uploading', errorKey: undefined, errorVars: undefined,
    } : item));
    void startUpload(id, file);
  }

  function choose(template: Template): void {
    setPicker(null);
    rememberTemplate(template.id);
    // 2.8.0：不再把整段提示词塞进输入框，只显示模板卡 + 变量输入项
    setDraft({ template, values: {} });
    requestAnimationFrame(() => {
      const first = firstField.current ?? ref.current;
      first?.focus({ preventScroll: true });
    });
  }

  /** 「编辑完整提示词」：退回旧方式，把（已代入变量的）提示词放进输入框。 */
  function expandDraft(): void {
    if (!draft) return;
    const filled = applyTemplateFields(fullPrompt(draft.template, lang), draft.values, text, false, lang);
    setDraft(null);
    setText(filled);
    requestAnimationFrame(() => {
      autosize();
      const el = ref.current;
      if (!el) return;
      // preventScroll：.wb 根节点曾经被 focus 滚走（侧栏消失、内容上移）
      el.focus({ preventScroll: true });
      // 选中第一个 [变量]，用户直接打字替换
      const start = el.value.indexOf('[');
      const end = start >= 0 ? el.value.indexOf(']', start) : -1;
      if (start >= 0 && end > start) el.setSelectionRange(start, end + 1);
      el.scrollTop = 0;
    });
  }

  const stopMode = running;
  const uploading = attachments.some((item) => item.status === 'uploading');
  const failed = attachments.some((item) => item.status === 'error');
  const readyIds = attachments.flatMap((item) => item.status === 'ready' && item.uploadId ? [item.uploadId] : []);
  async function submit(): Promise<void> {
    if (stopMode) { onStop(); return; }
    const sentDraft = draft;
    const extra = text;
    const value = sentDraft ? applyTemplateFields(fullPrompt(sentDraft.template, lang), sentDraft.values, extra, true, lang) : text.trim();
    // 上传中 / 失败时不能发：失败附件必须重试或移除，否则用户以为发出去了而实际没有。
    if (!value || sending || disabled || uploading || failed) return;
    setSending(true);
    setText('');
    setNotice(undefined);
    requestAnimationFrame(autosize);
    const ok = await onSend(value, {
      incognito: incognito?.value ?? false,
      ...(readyIds.length ? {
        uploadIds: readyIds,
        // 乐观气泡里的文件名 / 大小（消息落库前用；落库后换成人服务器返回的 metadata）
        files: attachments.flatMap((item): AttachmentSummary[] => item.status === 'ready'
          ? [{ name: item.name, size: item.size, contentType: item.contentType }] : []),
      } : {}),
    });
    setSending(false);
    if (!ok) {
      setText(sentDraft ? extra : value);
      requestAnimationFrame(autosize);
    } else {
      if (sentDraft) setDraft(null);
      clearAttachments();
    }
    // 同上：发送后把焦点还给输入框，但不能让浏览器为了“可见”去滚动 .wb
    ref.current?.focus({ preventScroll: true });
  }

  return (
    <div
      className={`wb-composer glass-composer ${dragging ? 'dragging' : ''}`} ref={wrap}
      onDragEnter={(event) => {
        if (!event.dataTransfer?.types?.includes('Files')) return;
        event.preventDefault();
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer?.types?.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(event) => {
        if (!event.dataTransfer) return;
        event.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        addFiles(Array.from(event.dataTransfer.files ?? []));
      }}
    >
      {picker && <TemplatePicker kind={picker} onKind={setPicker} onChoose={choose} onClose={() => setPicker(null)} />}
      {dragging && <div className="wb-drop" aria-hidden><Paperclip size={16} strokeWidth={1.7} />{t('attach.drop')}</div>}
      {draft && (
        <TemplateDraftCard
          draft={draft} fields={draftFields} firstRef={firstField}
          onChange={(key, value) => setDraft((current) => current && { ...current, values: { ...current.values, [key]: value } })}
          onRemove={() => { setDraft(null); ref.current?.focus({ preventScroll: true }); }}
          onExpand={expandDraft}
        />
      )}
      <AttachmentStrip items={attachments} onRemove={removeAttachment} onRetry={retryAttachment} />
      {notice && <p className="wb-atts-notice" role="alert">{t(notice.key, notice.vars)}</p>}
      <input
        ref={fileInput} type="file" multiple className="wb-file-input" tabIndex={-1} aria-hidden="true"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          // 清空 value：同一个文件再选一次也会触发 change
          event.target.value = '';
          addFiles(files);
        }}
      />
      <textarea
        ref={ref} rows={1} aria-label={t('composer.aria')} value={text} disabled={disabled} enterKeyHint="send"
        placeholder={draft ? t('tplDraft.extra') : t('composer.placeholder')}
        onChange={(event) => { setText(event.target.value); autosize(); }}
        onPaste={(event) => {
          // 粘贴截图（剪贴板里的文件）直接进附件条，不塞进正文
          const files = Array.from(event.clipboardData?.files ?? []);
          if (!files.length) return;
          event.preventDefault();
          addFiles(files);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            void submit();
          }
          // 2.9.0：运行中在输入框按 Esc = 停止（模板弹窗开着时 Esc 先关弹窗）
          if (event.key === 'Escape' && stopMode && !stopping && !picker) {
            event.preventDefault();
            onStop();
          }
        }}
      />
      <div className="wb-tools">
        <button
          type="button" className="wb-chip icon" aria-label={t('attach.add')} title={t('attach.addHint')}
          disabled={disabled || attachments.length >= MAX_ATTACHMENTS}
          onClick={() => fileInput.current?.click()}
        >
          <Paperclip size={16} strokeWidth={1.8} aria-hidden />
        </button>
        <button
          type="button" className={`wb-chip ${picker ? 'on' : ''}`} aria-haspopup="dialog" aria-expanded={Boolean(picker)}
          onClick={() => setPicker((v) => v ? null : 'site')}
        >
          <LayoutTemplate size={14} strokeWidth={1.8} aria-hidden />{t('composer.template')}
        </button>
        {incognito && (
          <button
            type="button" className={`wb-chip ${incognito.value ? 'on' : ''}`}
            aria-pressed={incognito.value}
            title={incognito.value ? t('composer.incognitoOn') : t('composer.incognitoOff')}
            onClick={() => incognito.onChange(!incognito.value)}
          >
            <EyeOff size={14} strokeWidth={1.8} aria-hidden />{t('composer.incognito')}
          </button>
        )}
        <span className="sp" />
        <span className="wb-hint">{uploading ? t('attach.uploading') : failed ? t('attach.someFailed') : t('composer.hint')}</span>
        <button
          type="button"
          className={`wb-send btn-primary${stopMode ? ' is-stop' : ''}${stopping ? ' is-stopping' : ''}`}
          aria-label={stopMode ? (stopping ? t('composer.stopping') : t('composer.stop')) : t('composer.send')}
          title={stopMode && !stopping ? t('composer.stopHint') : undefined}
          disabled={stopMode ? stopping : disabled || sending || (!text.trim() && !draft) || uploading || failed} onClick={() => void submit()}
        >
          {/* 发送 ↔ 停止：两个图标常驻，用 CSS 交叉变形，不重新挂载，切换才顺滑 */}
          <span className="wb-send-ic up" aria-hidden><ArrowUp size={17} strokeWidth={2.4} /></span>
          <span className="wb-send-ic stop" aria-hidden><i /></span>
          <svg className="wb-send-ring" viewBox="0 0 48 48" aria-hidden><circle className="tr" cx="24" cy="24" r="22" /><circle className="arc" cx="24" cy="24" r="22" pathLength="100" /></svg>
        </button>
      </div>
    </div>
  );
}

// ---------- 预览 ----------
export interface PreviewItem { id: string; type: TaskType; url: string; title: string; imageUrl?: string; posterUrl?: string; files?: TaskResultFile[] }

/**
 * 预览面板该显示的整份 PDF（3.15.0）：
 *   - 多文件：当前 tab 的文件的 pdf；
 *   - 单个 Word / Excel：唯一那个文件的 pdf；
 *   - PPT（3.15.6）：pptx 那条记录的 pdf——worker 另存的不带下载头的副本（__checks/slides.pdf）。
 *     绝不用 kind='pdf' 那条交付文件的 url：它带「下载」响应头，内嵌会直接触发下载（3.15.1）。
 *     老 PPT 任务没有这份副本，仍显示首页图。
 */
export function previewPdfUrl(item: PreviewItem | undefined, activeFile?: TaskResultFile): string | undefined {
  if (!item) return undefined;
  if (activeFile) return activeFile.pdf;
  const files = (item.files ?? []).filter((file) => file.kind !== 'zip');
  if (isOfficeTaskType(item.type) && files.length === 1) return files[0]!.pdf;
  if (item.type === 'slides') return files.find((file) => file.kind === 'pptx')?.pdf;
  return undefined;
}

/** 触屏为主的设备（手机、平板）：页面里内嵌 PDF 基本显示不出来。 */
function coarsePointer(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
}

export function PreviewPanel({ items, selected: selectedItem, onSelect, onClose, selectedFile, onSelectFile }: {
  items: PreviewItem[];
  selected: PreviewItem | undefined;
  onSelect: (id: string) => void;
  onClose: () => void;
  /** 3.13 多文件：当前预览的文件名（task_result.files[].name）。 */
  selectedFile?: string;
  onSelectFile?: (name: string) => void;
}): React.JSX.Element {
  const { lang, t } = useI18n();
  const [unavailablePreview, setUnavailablePreview] = useState<string>();
  // 多文件 Office 任务：在面板顶部列出文件，切换哪个就换哪张预览图
  const docFiles = selectedItem && isOfficeTaskType(selectedItem.type)
    ? (selectedItem.files ?? []).filter((file) => file.kind !== 'zip')
    : [];
  const multiFiles = docFiles.length > 1 ? docFiles : undefined;
  const activeFile = multiFiles ? multiFiles.find((file) => file.name === selectedFile) ?? multiFiles[0] : undefined;
  const selected = selectedItem && activeFile
    ? { ...selectedItem, url: activeFile.url, imageUrl: activeFile.preview }
    : selectedItem;
  const imageUnavailable = Boolean(selected?.imageUrl && selected.imageUrl === unavailablePreview);
  const slideFiles = selected?.type === 'slides' ? selected.files : undefined;
  const isSlidesFile = Boolean(slideFiles?.length);
  const officeFileName = activeFile ? baseName(activeFile.name)
    : selected?.imageUrl && !isSlidesFile ? artifactFileName(selected.url, selected.title) : undefined;
  const slideFileName = slideFiles?.find((file) => file.kind === 'pptx')?.name;
  // 3.15.0：有整份 PDF 时，用浏览器自带的 PDF 查看器显示（能翻全部页、缩放）。
  // 手机浏览器大多不能在页面里内嵌 PDF，仍显示首页图，页头给「打开完整 PDF」。
  const pdfUrl = previewPdfUrl(selectedItem, activeFile);
  const showPdf = Boolean(pdfUrl) && !coarsePointer();
  const header = slideFileName ?? officeFileName ?? selected?.url.replace(/^https?:\/\//, '') ?? t('preview.title');
  return (
    <>
      <div className="wb-grab" />
      <div className="wb-pv-h">
        {items.length > 1 && selected ? (
          <select aria-label={t('preview.chooseAria')} value={selected.id} onChange={(event) => onSelect(event.target.value)}>
            {items.map((item, index) => <option key={item.id} value={item.id}>{taskTypeName(item.type, lang)} · {index + 1}</option>)}
          </select>
        ) : null}
        <span className="u2" title={slideFileName ?? officeFileName}>{header}</span>
        {activeFile && (
          <a className="icon-btn" href={activeFile.url} download={baseName(activeFile.name)} aria-label={t('artifact.downloadFile', { file: baseName(activeFile.name) })}>
            <Download size={14} aria-hidden />
          </a>
        )}
        {pdfUrl ? (
          <a className="icon-btn" href={pdfUrl} target="_blank" rel="noopener noreferrer" aria-label={t('preview.openPdf')} title={t('preview.openPdf')}>
            <ExternalLink size={14} aria-hidden />
          </a>
        ) : selected && !imageUnavailable && !isSlidesFile && !(activeFile && !activeFile.preview) && (
          <a className="icon-btn" href={selected.imageUrl ?? selected.url} target="_blank" rel="noopener noreferrer" aria-label={t('preview.newWindow')}>
            <ExternalLink size={14} aria-hidden />
          </a>
        )}
        <button type="button" className="icon-btn" aria-label={t('preview.close')} onClick={onClose}><X size={15} aria-hidden /></button>
      </div>
      {multiFiles && activeFile && (
        <div className="wb-pv-files" role="tablist" aria-label={t('preview.filesAria')}>
          {multiFiles.map((file) => (
            <button
              key={file.url}
              type="button"
              role="tab"
              aria-selected={file === activeFile}
              title={file.name}
              onClick={() => onSelectFile?.(file.name)}
            >
              <FileKindIcon kind={file.kind} size={13} /><span>{baseName(file.name)}</span>
            </button>
          ))}
        </div>
      )}
      <div className="wb-pv-b">
        {!selected ? <p className="wb-pv-empty">{t('preview.empty')}</p>
          : showPdf && pdfUrl
            ? <iframe key={pdfUrl} className="wb-pv-pdf" src={`${pdfUrl}#view=FitH`} title={t('preview.pdfTitle', { name: slideFileName ?? officeFileName ?? '' })} />
          : activeFile && !activeFile.preview
            ? <p className="wb-pv-empty" role="status">{t('preview.noFilePreview')}</p>
          : selected.imageUrl
            ? imageUnavailable
              ? <p className="wb-pv-empty" role="status">{t('preview.imageFailed')}</p>
              : <div className="wb-office-preview" tabIndex={0} role="region" aria-label={t('preview.regionAria', { type: taskTypeName(selected.type, lang) })}>
                <img key={selected.imageUrl} src={selected.imageUrl} alt={t('preview.alt', { type: taskTypeName(selected.type, lang), name: slideFileName ?? officeFileName ?? '' })} onError={() => setUnavailablePreview(selected.imageUrl)} />
              </div>
            : isSlidesFile
              ? <p className="wb-pv-empty" role="status">{t('preview.filesFailed')}</p>
              : selected.type === 'video'
                ? <video key={selected.url} src={selected.url} poster={selected.posterUrl} controls preload="metadata" />
                : <iframe key={selected.url} src={selected.url} sandbox="allow-scripts" title={t('preview.iframeTitle', { type: taskTypeName(selected.type, lang) })} />}
      </div>
    </>
  );
}
