// 对话消息：记忆来源、选择题卡片、助手文本、用户气泡（#36 拆自 panels.tsx）。
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AskOption, MemorySource } from '@fcloud/shared';
import { Brain, Check, ChevronDown, CircleHelp, Copy, PencilLine, RotateCw, Trash2 } from 'lucide-react';
import { MessageAttachments, type AttachmentView } from '../attachments.js';
import { hasMath, loadMath, mathLoaded, renderMarkdown } from '../markdown.js';
import { ApiRequestError } from '../../api.js';
import { useI18n } from '../../i18n.js';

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
export function useMarkdown(text: string): string {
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
