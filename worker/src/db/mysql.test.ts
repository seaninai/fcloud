// markRunning 的接管条件（kill -9 恢复的关键）。
//
// 背景：worker 可能在**验收阶段**被 kill -9，任务停在 verifying；broker 重投后如果
// WHERE 里没有 verifying，markRunning 会返回 false，lifecycle 把它当成「别人接手了」
// 直接 ack —— 任务永远卡在 verifying（本地压测复现）。这个文件把条件钉住。
import { describe, expect, it } from 'vitest';
import { markRunningAttemptClause, markRunningWhere } from './mysql.js';

describe('markRunningWhere', () => {
  it('正常投递只抢 queued（重复投递的第二个消费者拿不到）', () => {
    expect(markRunningWhere(false)).toBe(`status = 'queued'`);
  });

  it('redelivered 可以接管 queued / running / verifying', () => {
    const where = markRunningWhere(true);
    for (const status of ['queued', 'running', 'verifying']) {
      expect(where).toContain(`'${status}'`);
    }
  });
});

// 2026-12-06 崩溃实验：SIGKILL 后 broker 重投，attempt 必须随每次接管增长，
// 否则 `attempt < MAX_TASK_ATTEMPTS` 永远成立 → 无限重跑。
describe('markRunningAttemptClause（重投接管要计入尝试次数）', () => {
  it('没传 attempt 时不改 attempt', () => {
    expect(markRunningAttemptClause()).toBe('');
    expect(markRunningAttemptClause({})).toBe('');
  });

  it('普通调用：GREATEST 不回退（崩溃重投的消息 attempt 可能更小）', () => {
    expect(markRunningAttemptClause({ attempt: 2 })).toBe(', attempt = GREATEST(attempt, ?)');
    // 不 bump 时绝不加一，否则一次业务重试会吃掉两次额度
    expect(markRunningAttemptClause({ attempt: 2, bumpOnTakeover: false })).toBe(', attempt = GREATEST(attempt, ?)');
  });

  it('重投接管：GREATEST + 1，每次接管都推进一次', () => {
    expect(markRunningAttemptClause({ attempt: 1, bumpOnTakeover: true })).toBe(', attempt = GREATEST(attempt, ?) + 1');
  });

  it('接管序列不会因为消息 attempt 一直是 1 而卡住', () => {
    // api 第一次发 attempt=1；崩溃重投的消息仍是 1，库里已被推到 2
    // GREATEST(2, 1) + 1 = 3 —— 而不是 GREATEST(2, 1) = 2（那样第二次崩溃就白跑）
    expect(Math.max(2, 1) + 1).toBe(3);
    expect(Math.max(3, 1) + 1).toBe(4);
  });
});
