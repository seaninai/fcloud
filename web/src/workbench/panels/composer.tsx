// 输入框 Composer（#36 拆自 panels.tsx）。
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, EyeOff, LayoutTemplate, Paperclip } from 'lucide-react';
import { useI18n, type MessageKey } from '../../i18n.js';
import { MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, MAX_UPLOAD_TOTAL_BYTES, contentTypeForFile, isImageType, uploadErrorKey, uploadFile } from '../../upload.js';
import type { UploadedAttachment } from '../../upload.js';
import { AttachmentStrip, type AttachmentSummary, type DraftAttachment } from '../attachments.js';
import { fullPrompt, rememberTemplate, type Template, type TemplateKind } from '../templates.js';
import { applyTemplateFields, templateFields } from '../template-fields.js';
import { TemplatePicker } from './template-picker.js';
import { TemplateDraftCard, type TemplateDraft } from './template-draft.js';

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
