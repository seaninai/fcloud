// issue #77：按用户每日 token 额度。
//
// 这一层是「额度怎么算」的纯逻辑：键格式、跨天 TTL、两道闸的判断口径。
// 沙箱 / 队列行为在 api/src/budget.test.ts 与 worker/src/queue/budget.test.ts 里。
import { describe, expect, it } from 'vitest';
import { LIMITS, REDIS_KEYS, tokensPerUserExpiryEpoch } from './index.js';

describe('按用户 token 键（#77）', () => {
  it('键是 tokens:<YYYYMMDD>:u:<userId>，和全站键区分开', () => {
    expect(REDIS_KEYS.tokensDailyPerUser('20261205', 42)).toBe('tokens:20261205:u:42');
    expect(REDIS_KEYS.tokensDaily('20261205')).toBe('tokens:20261205');
    // 两个键不能相同：一个用户把全站额度写满是最典型的 bug
    expect(REDIS_KEYS.tokensDailyPerUser('20261205', 42)).not.toBe(REDIS_KEYS.tokensDaily('20261205'));
  });

  it('不同用户、不同日期互不干扰', () => {
    expect(REDIS_KEYS.tokensDailyPerUser('20261205', 1)).not.toBe(REDIS_KEYS.tokensDailyPerUser('20261205', 2));
    expect(REDIS_KEYS.tokensDailyPerUser('20261205', 1)).not.toBe(REDIS_KEYS.tokensDailyPerUser('20261206', 1));
  });

  it('userId 传字符串也能拼（api 里 id 可能来自 URL 字符串）', () => {
    expect(REDIS_KEYS.tokensDailyPerUser('20261205', '42')).toBe('tokens:20261205:u:42');
  });
});

describe('用户键的过期时间（#77）', () => {
  const epoch = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

  it('过期时间 = 次日 UTC 零点 + 宽限 1 小时', () => {
    const at = new Date('2026-12-05T08:30:00Z');
    expect(tokensPerUserExpiryEpoch(at)).toBe(epoch('2026-12-06T01:00:00Z'));
    expect(LIMITS.tokensPerUserTtlGraceSeconds).toBe(3600);
  });

  it('当天零点与临近零点算出来的过期时间相同（同一个 UTC 日）', () => {
    const start = tokensPerUserExpiryEpoch(new Date('2026-12-05T00:00:00Z'));
    const late = tokensPerUserExpiryEpoch(new Date('2026-12-05T23:59:59Z'));
    expect(start).toBe(late);
  });

  it('跨月 / 跨年也落在次日零点（不是加固定 24 小时）', () => {
    expect(tokensPerUserExpiryEpoch(new Date('2026-12-31T23:00:00Z'))).toBe(epoch('2027-01-01T01:00:00Z'));
    expect(tokensPerUserExpiryEpoch(new Date('2027-02-28T12:00:00Z'))).toBe(epoch('2027-03-01T01:00:00Z'));
  });

  it('过期时间永远在「现在」之后（键不会立刻失效）', () => {
    for (const iso of ['2026-12-05T00:00:00Z', '2026-12-05T23:59:59Z', '2026-12-31T23:59:00Z']) {
      const now = new Date(iso);
      expect(tokensPerUserExpiryEpoch(now)).toBeGreaterThan(Math.floor(now.getTime() / 1000));
    }
  });
});
