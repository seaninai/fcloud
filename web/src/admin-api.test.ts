import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatCount,
  formatCpuMs,
  formatExpiry,
  isInviteUsable,
  toCreateInviteInput,
  validateInviteForm,
} from './admin-api.js';
import type { Invite } from '@fcloud/shared';

const invite = (over: Partial<Invite> = {}): Invite => ({
  id: 1,
  code: 'ABCD2345EFGH',
  maxUses: 1,
  usedCount: 0,
  expiresAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

describe('isInviteUsable：可用性判断', () => {
  const now = Date.parse('2026-12-03T00:00:00.000Z');

  it('没过期且未用满 → 可用', () => {
    expect(isInviteUsable(invite(), now)).toBe(true);
    expect(isInviteUsable(invite({ maxUses: 3, usedCount: 2 }), now)).toBe(true);
  });

  it('已用满 → 不可用（即使没过期）', () => {
    expect(isInviteUsable(invite({ maxUses: 1, usedCount: 1 }), now)).toBe(false);
    expect(isInviteUsable(invite({ maxUses: 2, usedCount: 5 }), now)).toBe(false);
  });

  it('已过期 → 不可用（即使还有次数）', () => {
    expect(isInviteUsable(invite({ maxUses: 5, expiresAt: '2026-12-02T00:00:00.000Z' }), now)).toBe(false);
  });

  it('正好到过期时刻 → 不可用（严格大于才算有效）', () => {
    expect(isInviteUsable(invite({ expiresAt: '2026-12-03T00:00:00.000Z' }), now)).toBe(false);
  });

  it('过期时间解析不了 → 按不可用处理', () => {
    expect(isInviteUsable(invite({ expiresAt: 'not-a-date' }), now)).toBe(false);
  });
});

describe('formatExpiry：过期时间文案', () => {
  const now = Date.parse('2026-12-03T00:00:00.000Z');

  it('null → 不过期', () => {
    expect(formatExpiry(null, now)).toBe('不过期');
  });

  it('未来时间 → 显示具体时间', () => {
    const text = formatExpiry('2026-12-10T00:00:00.000Z', now);
    expect(text).not.toContain('过期');
    expect(text).toMatch(/2026/);
  });

  it('过去时间 → 带「过期」字样', () => {
    expect(formatExpiry('2026-12-01T00:00:00.000Z', now)).toContain('过期');
  });

  it('非法时间 → 时间无效', () => {
    expect(formatExpiry('garbage', now)).toBe('时间无效');
  });
});

describe('formatBytes：存储占用', () => {
  it('1024 进制换算', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
    expect(formatBytes(15 * 1024 * 1024)).toBe('15 MB');
    expect(formatBytes(2 * 1024 ** 3)).toBe('2.0 GB');
  });

  it('非法值 → 占位符，不抛错', () => {
    expect(formatBytes(-1)).toBe('—');
    expect(formatBytes(Number.NaN)).toBe('—');
  });
});

describe('formatCount：千分位', () => {
  it('大数字加分隔符', () => {
    expect(formatCount(0)).toBe('0');
    expect(formatCount(1234567)).toBe((1234567).toLocaleString('zh-CN'));
  });

  it('非法值 → 占位符', () => {
    expect(formatCount(Number.NaN)).toBe('—');
  });
});

describe('formatCpuMs：沙箱实测占用（issue #110）', () => {
  it('毫秒 / 秒 / 分秒三档', () => {
    expect(formatCpuMs(0)).toBe('0ms');
    expect(formatCpuMs(320)).toBe('320ms');
    expect(formatCpuMs(1500)).toBe('1.5s');
    expect(formatCpuMs(42_000)).toBe('42s');
    expect(formatCpuMs(185_000)).toBe('3m 5s');
  });

  it('读不到（null / undefined / 非法）→ 「—」，与 0 区分', () => {
    expect(formatCpuMs(null)).toBe('—');
    expect(formatCpuMs(undefined)).toBe('—');
    expect(formatCpuMs(Number.NaN)).toBe('—');
    expect(formatCpuMs(-1)).toBe('—');
    // 0 是「读到了但没消耗」，必须显示出来
    expect(formatCpuMs(0)).toBe('0ms');
  });
});

describe('validateInviteForm：邀请码表单', () => {
  it('两项都留空 → 合法（后端用默认值）', () => {
    expect(validateInviteForm({ maxUses: '', expiresInDays: '' })).toEqual({});
  });

  it('正整数 → 合法', () => {
    expect(validateInviteForm({ maxUses: '5', expiresInDays: '30' })).toEqual({});
  });

  it('0 / 负数 / 小数 / 非数字 → 报错', () => {
    for (const bad of ['0', '-1', '3.5', 'abc', ' ']) {
      const errors = validateInviteForm({ maxUses: bad, expiresInDays: '' });
      if (bad.trim() === '') expect(errors.maxUses).toBeUndefined();
      else expect(errors.maxUses).toBe('必须是 ≥ 1 的整数');
    }
  });

  it('两个字段都非法时都报', () => {
    const errors = validateInviteForm({ maxUses: '0', expiresInDays: 'x' });
    expect(errors.maxUses).toBeDefined();
    expect(errors.expiresInDays).toBeDefined();
  });
});

describe('toCreateInviteInput：表单 → 请求体', () => {
  it('留空就不传（让后端用默认值）', () => {
    expect(toCreateInviteInput({ maxUses: '', expiresInDays: '' })).toEqual({});
  });

  it('填了就转成数字', () => {
    expect(toCreateInviteInput({ maxUses: '5', expiresInDays: '30' })).toEqual({ maxUses: 5, expiresInDays: 30 });
  });

  it('只填一项时另一项不出现', () => {
    expect(toCreateInviteInput({ maxUses: '2', expiresInDays: '' })).toEqual({ maxUses: 2 });
  });
});

describe('按用户限制：显示与表单（含旧 api 缺字段）', () => {
  it('limits 缺失 → 三项都显示默认（不抛错）', async () => {
    const { formatUserLimits, EMPTY_USER_LIMITS, formatTokenBudget } = await import('./admin-api.js');
    expect(EMPTY_USER_LIMITS).toEqual({ maxRunning: null, submitsPerMinute: null, dailyTokenBudget: null });
    expect(formatUserLimits(undefined)).toBe('并发 默认（2） · 提交 默认（6）/分 · 额度 默认');
    expect(formatTokenBudget(null)).toBe('默认');
    expect(formatTokenBudget(500_000_000)).toBe('5 亿');
    expect(formatTokenBudget(12_345)).toBe((12_345).toLocaleString('zh-CN'));
  });

  it('有覆盖值 → 显示数字；表单把 null 变成空串', async () => {
    const { formatUserLimits, toUserLimitsFormValues, toUpdateUserLimitsInput } = await import('./admin-api.js');
    expect(formatUserLimits({ maxRunning: 10, submitsPerMinute: 60, dailyTokenBudget: 500_000_000 }))
      .toBe('并发 10 · 提交 60/分 · 额度 5 亿');
    expect(toUserLimitsFormValues(undefined)).toEqual({ maxRunning: '', submitsPerMinute: '', dailyTokenBudget: '' });
    expect(toUpdateUserLimitsInput({ maxRunning: '10', submitsPerMinute: '', dailyTokenBudget: '  ' }))
      .toEqual({ maxRunning: 10, submitsPerMinute: null, dailyTokenBudget: null });
  });
});

describe('diffUserLimitsInput：只带改动过的字段', () => {
  it('只改一项 → 只带一项（其余字段不动，避免覆盖别人刚改的值）', async () => {
    const { diffUserLimitsInput } = await import('./admin-api.js');
    const initial = { maxRunning: '', submitsPerMinute: '60', dailyTokenBudget: '500000000' };
    expect(diffUserLimitsInput({ maxRunning: '10', submitsPerMinute: '60', dailyTokenBudget: '500000000' }, initial))
      .toEqual({ maxRunning: 10 });
  });

  it('清空一项 = 恢复该项默认（null）', async () => {
    const { diffUserLimitsInput } = await import('./admin-api.js');
    expect(diffUserLimitsInput({ maxRunning: '', submitsPerMinute: '60', dailyTokenBudget: '' }, { maxRunning: '10', submitsPerMinute: '60', dailyTokenBudget: '' }))
      .toEqual({ maxRunning: null });
  });

  it('没有改动 → 空对象', async () => {
    const { diffUserLimitsInput } = await import('./admin-api.js');
    const values = { maxRunning: '10', submitsPerMinute: '', dailyTokenBudget: '' };
    expect(diffUserLimitsInput(values, { ...values })).toEqual({});
  });
});
