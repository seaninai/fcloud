import { describe, expect, it } from 'vitest';
import { formatHours, formatUtc, formatWaitMinutes, oneLine, taskTypeLabel, truncateUtf8 } from './text.js';

describe('告警文案工具', () => {
  it('六种任务类型都有中文名；未知类型原样显示', () => {
    expect(taskTypeLabel('site')).toBe('建站');
    expect(taskTypeLabel('video')).toBe('视频');
    expect(taskTypeLabel('slides')).toBe('PPT');
    expect(taskTypeLabel('review')).toBe('评审');
    expect(taskTypeLabel('docx')).toBe('Word');
    expect(taskTypeLabel('xlsx')).toBe('Excel');
    expect(taskTypeLabel('future-type')).toBe('future-type');
    expect(taskTypeLabel('')).toBe('未知类型');
  });

  it('oneLine 把换行 / 制表符 / 连续空白压成一个空格', () => {
    expect(oneLine('  a\n\nb\tc   d  ')).toBe('a b c d');
  });

  it('truncateUtf8 按字节截断且不切开中文 / emoji', () => {
    const long = '【fcloud 告警】' + '沙箱异常😀'.repeat(500);
    const out = truncateUtf8(long, 2000);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(2000);
    expect(out.endsWith('…')).toBe(true);
    expect(out.startsWith('【fcloud 告警】')).toBe(true);
    // 没有落单的代理项（emoji 被切开时会出现）
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(out).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('未超长时原样返回', () => {
    expect(truncateUtf8('短消息', 2000)).toBe('短消息');
  });

  it('时间 / 时长格式化：UTC、小时、边界', () => {
    expect(formatUtc('2026-12-05T08:12:34.000Z')).toBe('2026-12-05 08:12 UTC');
    expect(formatUtc(null)).toBe('未知时间');
    expect(formatUtc('not-a-date')).toBe('未知时间');
    expect(formatHours(27.4 * 3_600_000)).toBe('27.4 小时');
    expect(formatWaitMinutes(20.01)).toBe('20 分钟');
    expect(formatWaitMinutes(90)).toBe('1.5 小时');
    expect(formatWaitMinutes(Number.NaN)).toBe('未知时长');
  });
});
