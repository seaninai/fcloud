// 成果卡与文件列表（#36 拆自 panels.tsx）。
import { useState } from 'react';
import { isOfficeTaskType, type TaskResultFile, type TaskType } from '@fcloud/shared';
import { Check, ChevronDown, CircleAlert, Download, Eye, FileArchive, FileText, Maximize2, Presentation, Sheet } from 'lucide-react';
import { translate, useI18n, type Lang, type MessageKey } from '../../i18n.js';
import { taskTypeName, TypeIcon } from './base.js';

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

export const baseName = (name: string): string => name.split('/').at(-1) ?? name;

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

export function artifactFileName(url: string, fallback: string): string {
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

export function FileKindIcon({ kind, size = 15 }: { kind: TaskResultFile['kind']; size?: number }): React.JSX.Element {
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
