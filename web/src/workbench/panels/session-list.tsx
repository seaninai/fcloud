// 侧栏会话列表与重命名弹窗（#36 拆自 panels.tsx）。
import { Fragment, useEffect, useRef, useState } from 'react';
import type { Conversation } from '@fcloud/shared';
import { MoreHorizontal, PencilLine, Trash2 } from 'lucide-react';
import { conversationName, relTime } from './base.js';
import { useI18n, type MessageKey } from '../../i18n.js';
import { Modal } from '../dialog.js';
import type { SessionDot } from '../session-dots.js';
import { ApiRequestError } from '../../api.js';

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
