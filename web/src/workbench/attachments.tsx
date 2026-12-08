// 附件展示（2026-12）：输入框里的草稿附件、消息气泡里的附件、图片大图预览。
//
// 拆出来是为了 panels.tsx 不再继续膨胀；样式仍在 workbench.css，只用设计 token。
//
// 交互对齐 FinalCheck 桌面端：
//   - 输入框：图片显示缩略图，点开看大图；普通文件显示文件名 + 大小；每个都有移除按钮
//   - 消息：图片排成缩略图网格（点开大图，多张可左右切）；文件是一行，点了下载 / 打开
//   - 大图遮罩：Esc / 点背景关闭，← → 切换，点击图片本身不关闭
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, FileText, RotateCw, X } from 'lucide-react';
import { useI18n, type MessageKey } from '../i18n.js';
import { formatBytes, isImageType } from '../upload.js';

/** 输入框里一个附件的本地状态（uploadId 在预签名 + PUT 成功后才会有）。 */
export interface DraftAttachment {
  /** 本地 key：上传失败时还没有 uploadId，用它做列表 key 与更新目标。 */
  id: string;
  name: string;
  size: number;
  contentType: string;
  status: 'uploading' | 'ready' | 'error';
  uploadId?: string;
  /** 图片的 object URL（上传中当预览垫图，也用于输入框缩略图）。 */
  preview?: string;
  /** 失败原因（i18n key）。 */
  errorKey?: MessageKey;
  errorVars?: Record<string, string | number>;
  /** 失败是否值得重试（类型 / 体积问题重试也没用，只给移除）。 */
  retryable?: boolean;
}

/** 消息气泡里的一个附件：metadata 还没到时只有 uploadId。 */
export interface AttachmentView {
  uploadId: string;
  name?: string;
  size?: number;
  contentType?: string;
  url?: string;
  downloadUrl?: string;
}

/** 附件摘要（发送时的乐观展示用；不含 URL）。 */
export interface AttachmentSummary {
  name: string;
  size: number;
  contentType: string;
}

/** 输入框上方的附件条（图片缩略图 / 文件 chip / 上传中 / 失败重试）。 */
export function AttachmentStrip({ items, onRemove, onRetry }: {
  items: DraftAttachment[];
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}): React.JSX.Element | null {
  const { t } = useI18n();
  if (items.length === 0) return null;
  return (
    <ul className="wb-atts draft" aria-label={t('attach.list')}>
      {items.map((item) => {
        const image = isImageType(item.contentType) ? item.preview : undefined;
        const label = item.errorKey ? t(item.errorKey, item.errorVars) : t('attach.uploading');
        return (
          <li
            key={item.id}
            className={`wb-att ${item.status}`}
            title={item.status === 'error' ? label : `${item.name} · ${formatBytes(item.size)}`}
          >
            {image ? (
              <img className="wb-att-thumb" src={item.preview} alt="" loading="lazy" />
            ) : (
              <span className="wb-att-ico" aria-hidden><FileText size={15} strokeWidth={1.7} /></span>
            )}
            <span className="wb-att-meta">
              <span className="wb-att-name">{item.name}</span>
              <span className="wb-att-sub">
                {item.status === 'uploading' && <i className="wb-att-spin" aria-hidden />}
                {item.status === 'error' ? label : formatBytes(item.size)}
              </span>
            </span>
            {item.status === 'error' && item.retryable !== false && (
              <button type="button" className="wb-att-btn" onClick={() => onRetry(item.id)} aria-label={t('attach.retry')} title={t('attach.retry')}>
                <RotateCw size={13} aria-hidden />
              </button>
            )}
            <button
              type="button" className="wb-att-btn del" onClick={() => onRemove(item.id)}
              aria-label={t('attach.remove', { name: item.name })} title={t('attach.remove', { name: item.name })}
            >
              <X size={13} aria-hidden />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

interface LightboxItem { url: string; name: string }

/** 图片大图：遮罩 + 居中 + 多张左右切。Esc / 点背景关闭。 */
export function ImageLightbox({ items, index, onIndex, onClose }: {
  items: LightboxItem[];
  index: number;
  onIndex: (next: number) => void;
  onClose: () => void;
}): React.JSX.Element | null {
  const { t } = useI18n();
  const close = useRef(onClose);
  close.current = onClose;
  const step = useRef(onIndex);
  step.current = onIndex;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const bodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') { event.preventDefault(); close.current(); }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); step.current((index - 1 + items.length) % items.length); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); step.current((index + 1) % items.length); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = bodyOverflow;
      if (previous?.isConnected) previous.focus();
    };
  }, [index, items.length]);

  const current = items[index];
  if (!current) return null;
  const many = items.length > 1;
  // 挂到 .wb 根元素上：保留设计 token；.wb 本身没有 transform/backdrop-filter，
  // position: fixed 仍然相对视口（挂在输入框里会被 backdrop-filter 裁住）。
  const root = typeof document === 'undefined' ? null : document.querySelector('.wb');
  const overlay = (
    <div
      className="wb-lightbox" role="dialog" aria-modal="true" aria-label={t('attach.preview')}
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div className="wb-lb-bar">
        <span className="wb-lb-name" title={current.name}>{current.name}</span>
        {many && <span className="wb-lb-count">{index + 1} / {items.length}</span>}
        <button type="button" className="wb-lb-btn" onClick={onClose} aria-label={t('attach.closePreview')} title={t('attach.closePreview')}>
          <X size={17} aria-hidden />
        </button>
      </div>
      {many && (
        <>
          <button
            type="button" className="wb-lb-nav prev" aria-label={t('attach.prev')} title={t('attach.prev')}
            onClick={() => onIndex((index - 1 + items.length) % items.length)}
          >
            <ChevronLeft size={22} aria-hidden />
          </button>
          <button
            type="button" className="wb-lb-nav next" aria-label={t('attach.next')} title={t('attach.next')}
            onClick={() => onIndex((index + 1) % items.length)}
          >
            <ChevronRight size={22} aria-hidden />
          </button>
        </>
      )}
      <img className="wb-lb-img" src={current.url} alt={current.name} />
    </div>
  );
  return root ? createPortal(overlay, root) : overlay;
}

/**
 * 消息气泡里的附件。
 * status：metadata 还没到 / 加载失败；此时只显示「附件 N 个」占位，不显示破图。
 */
export function MessageAttachments({ items, status, pending }: {
  items: AttachmentView[];
  status?: 'loading' | 'error';
  pending?: boolean;
}): React.JSX.Element | null {
  const { t } = useI18n();
  const [viewer, setViewer] = useState<number | null>(null);
  if (items.length === 0) return null;
  const images = items.filter((item): item is AttachmentView & { url: string; name: string } =>
    Boolean(item.url) && isImageType(item.contentType));
  const files = items.filter((item) => !(item.url && isImageType(item.contentType)));
  const unavailable = status === 'error';

  return (
    <div className={`wb-atts msg ${pending ? 'pending' : ''}`} aria-label={t('attach.list')}>
      {images.length > 0 && (
        <div className="wb-atts-grid">
          {images.map((item, i) => (
            <button
              key={item.uploadId} type="button" className="wb-att-img" title={t('attach.viewImage', { name: item.name })}
              aria-label={t('attach.viewImage', { name: item.name })} onClick={() => setViewer(i)}
            >
              <img src={item.url} alt={item.name} loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <ul className="wb-atts-files">
          {files.map((item) => item.url && item.name ? (
            <li key={item.uploadId}>
              <a
                className="wb-file" href={item.downloadUrl ?? item.url} target="_blank" rel="noreferrer" download={item.name}
                title={t('attach.openFile', { name: item.name })}
              >
                <FileText size={14} strokeWidth={1.7} aria-hidden />
                <span className="wb-file-name">{item.name}</span>
                {typeof item.size === 'number' && <span className="wb-file-size">{formatBytes(item.size)}</span>}
              </a>
            </li>
          ) : (
            <li key={item.uploadId} className="wb-file pending">
              <FileText size={14} strokeWidth={1.7} aria-hidden />
              <span className="wb-file-name">{item.name ?? t('attach.loading')}</span>
              {typeof item.size === 'number' && <span className="wb-file-size">{formatBytes(item.size)}</span>}
            </li>
          ))}
        </ul>
      )}
      {unavailable && <p className="wb-atts-note">{t('attach.unavailable')}</p>}
      {viewer !== null && images[viewer] && (
        <ImageLightbox
          items={images.map((item) => ({ url: item.url, name: item.name }))}
          index={viewer} onIndex={setViewer} onClose={() => setViewer(null)}
        />
      )}
    </div>
  );
}
