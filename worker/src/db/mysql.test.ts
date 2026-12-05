// markRunning 的接管条件（kill -9 恢复的关键）。
//
// 背景：worker 可能在**验收阶段**被 kill -9，任务停在 verifying；broker 重投后如果
// WHERE 里没有 verifying，markRunning 会返回 false，lifecycle 把它当成「别人接手了」
// 直接 ack —— 任务永远卡在 verifying（本地压测复现）。这个文件把条件钉住。
import { describe, expect, it } from 'vitest';
import { markRunningWhere } from './mysql.js';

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
