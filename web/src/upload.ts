// 上传（2026-12）：浏览器预签名直传对象存储，api 只签名（CONTRACTS §7 / §8）。
//
// 流程：POST /api/uploads 拿 { uploadId, putUrl, contentType } → fetch PUT 到 putUrl
// → 发消息时只带 uploadIds（消息内容仍是 `{ type: 'uploads', uploadIds }`）。
//
// 单测见 upload.test.ts：只 stub fetch，不发真请求。
import { readLang } from './i18n.js';
import { LIMITS } from '@fcloud/shared';
import { ApiRequestError, request } from './api.js';
import type { MessageKey } from './i18n.js';

/** 一次最多几个附件（与 api 的 LIMITS.maxUploadsPerMessage 同一个数）。 */
export const MAX_ATTACHMENTS = LIMITS.maxUploadsPerMessage;
/** 单个文件上限（50MB，与 api 一致；预签名 PUT 直传，不经 api）。 */
export const MAX_UPLOAD_BYTES = LIMITS.uploadMaxBytes;
/** 一条消息所有附件加起来的上限（200MB，与 api 一致）。 */
export const MAX_UPLOAD_TOTAL_BYTES = LIMITS.uploadsTotalMaxBytes;

/** POST /api/uploads 的返回（CONTRACTS §7）。 */
export interface UploadTarget {
  uploadId: string;
  putUrl: string;
  expiresIn: number;
  name: string;
  size: number;
  contentType: string;
}

/** 上传完成后的附件（发消息 / 乐观展示用）。 */
export interface UploadedAttachment {
  uploadId: string;
  name: string;
  size: number;
  contentType: string;
}

/** GET /api/uploads?ids= 的一条（带预签名 URL）。 */
export interface UploadInfo extends UploadedAttachment {
  /** 内联查看（图片缩略图 / 大图）。 */
  url: string;
  /** 带 attachment，点文件名直接下载。 */
  downloadUrl: string;
}

/** 浏览器对未知扩展名经常不给 MIME；发请求前按后缀补一个（api 也会再归一化一次）。 */
const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', pdf: 'application/pdf', txt: 'text/plain',
  md: 'text/markdown', csv: 'text/csv', json: 'application/json', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav',
};

export function contentTypeForFile(file: Pick<File, 'name' | 'type'>): string {
  const given = (file.type || '').trim();
  if (given) return given;
  const dot = file.name.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  return EXTENSION_TYPES[file.name.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream';
}

export const isImageType = (contentType: string | undefined): boolean =>
  Boolean(contentType?.toLowerCase().startsWith('image/'));

/** 文件大小：B / KB / MB（保留 1 位小数，最多 1 位）。 */
export function formatBytes(bytes: number): string {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) {
    const kb = value / 1024;
    return `${kb >= 100 ? Math.round(kb) : Number(kb.toFixed(1))} KB`;
  }
  const mb = value / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : Number(mb.toFixed(1))} MB`;
}

/** 上传失败 → i18n key（错误码与 api/src/uploads.ts 对齐）。 */
export function uploadErrorKey(error: unknown): MessageKey {
  if (error instanceof ApiRequestError) {
    switch (error.code) {
      case 'FILE_TOO_LARGE': return 'attach.tooLarge';
      case 'UNSUPPORTED_FILE_TYPE': return 'attach.unsupported';
      case 'UPLOADS_DISABLED': return 'attach.disabled';
      case 'UNAUTHORIZED': return 'attach.unauthorized';
      case 'NETWORK': return 'attach.networkFailed';
      default: return 'attach.uploadFailed';
    }
  }
  return 'attach.uploadFailed';
}

/**
 * 选中文件后立刻上传：括号里的两步（拿预签名 + PUT）都在这里。
 * PUT 失败不能当成功——返回的附件永远带真 uploadId，否则发送时会引用一个不存在的对象。
 */
export async function uploadFile(file: File, signal?: AbortSignal): Promise<UploadedAttachment> {
  const contentType = contentTypeForFile(file);
  const target = await request<UploadTarget>('/api/uploads', {
    method: 'POST',
    body: {
      // 粘贴来的截图没有文件名时给一个（api 会清洗 / 截断）
      filename: file.name || 'screenshot.png',
      size: file.size,
      contentType,
    },
    ...(signal ? { signal } : {}),
  });

  let response: Response;
  try {
    response = await fetch(target.putUrl, {
      method: 'PUT',
      body: file,
      // 预签名 URL 自带凭证；不带 Cookie（跨域给对象存储发 Cookie 既没用也容易触发 CORS 失败）
      credentials: 'omit',
      // Content-Type 不在签名里（presigner 把它设为 unsignable），但对象元数据要用它
      headers: { 'content-type': target.contentType },
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiRequestError('UPLOAD_FAILED', readLang() === 'en' ? 'Upload failed. Check your connection and try again' : '上传失败，请检查网络后重试', 0);
  }
  if (!response.ok) {
    throw new ApiRequestError('UPLOAD_REJECTED', readLang() === 'en' ? `Upload failed (${response.status}). Please try again` : `上传失败（${response.status}），请重试`, response.status);
  }
  return {
    uploadId: target.uploadId,
    name: target.name,
    size: target.size,
    contentType: target.contentType,
  };
}

/** GET /api/uploads 单次最多 50 个 id（与 api/src/uploads.ts 的 UPLOAD_LOOKUP_MAX 一致）。 */
const UPLOAD_LOOKUP_MAX = 50;

/** 批量取附件元数据 + 预签名 URL；超过 50 个自动分批，避免长会话整页附件一起 400。 */
export async function uploadDetails(ids: string[], signal?: AbortSignal): Promise<UploadInfo[]> {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const uploads: UploadInfo[] = [];
  for (let start = 0; start < unique.length; start += UPLOAD_LOOKUP_MAX) {
    const chunk = unique.slice(start, start + UPLOAD_LOOKUP_MAX);
    const query = chunk.map((id) => encodeURIComponent(id)).join(',');
    const body = await request<{ uploads: UploadInfo[] }>(`/api/uploads?ids=${query}`, signal ? { signal } : {});
    uploads.push(...body.uploads);
  }
  return uploads;
}
