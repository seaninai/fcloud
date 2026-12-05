// 告警文案的公共处理：中文任务类型、单行化、按 UTF-8 字节截断、时间格式化。
import { MESSAGE_MAX_BYTES } from './constants.js';

/** 任务类型的中文名；未知类型原样显示，不出现 undefined。 */
export const TASK_TYPE_LABELS: Record<string, string> = {
  site: '建站',
  video: '视频',
  slides: 'PPT',
  review: '评审',
  docx: 'Word',
  xlsx: 'Excel',
};

export function taskTypeLabel(type: string): string {
  const value = (type ?? '').trim();
  return TASK_TYPE_LABELS[value] ?? (value || '未知类型');
}

/** 把任意详情压成一行：换行 / 制表符 / 连续空白都变成一个空格。 */
export function oneLine(text: string): string {
  return (text ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * 按 UTF-8 字节数截断，且不切开码点（emoji / 中文都不会变成乱码）。
 * 超长时保留前面的摘要，末尾加 `…`。
 */
export function truncateUtf8(text: string, maxBytes: number = MESSAGE_MAX_BYTES): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '…';
  const budget = maxBytes - Buffer.byteLength(suffix, 'utf8');
  let used = 0;
  let out = '';
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (used + bytes > budget) break;
    out += ch;
    used += bytes;
  }
  return `${out}${suffix}`;
}

/** ISO / Date → `YYYY-MM-DD HH:mm UTC`（告警统一用 UTC，和备份 / token 统计口径一致）。 */
export function formatUtc(value: string | Date | null | undefined): string {
  if (value === null || value === undefined) return '未知时间';
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) return '未知时间';
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** 分钟数 → 中文；>= 60 分钟显示成小时，保留一位小数。 */
export function formatWaitMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes < 0) return '未知时长';
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))} 分钟`;
  return `${(minutes / 60).toFixed(1)} 小时`;
}

/** 毫秒 → 小时，保留一位小数。 */
export function formatHours(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '未知';
  return `${(ms / 3_600_000).toFixed(1)} 小时`;
}
