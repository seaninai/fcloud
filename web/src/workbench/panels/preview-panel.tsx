// 预览面板（#36 拆自 panels.tsx）。
import { useState } from 'react';
import { isOfficeTaskType, type TaskResultFile, type TaskType } from '@fcloud/shared';
import { Download, ExternalLink, X } from 'lucide-react';
import { taskTypeName } from './base.js';
import { FileKindIcon, artifactFileName, baseName } from './artifact.js';
import { useI18n } from '../../i18n.js';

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
