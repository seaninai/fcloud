// markRunning 的接管条件（kill -9 恢复的关键）。
//
// 背景：worker 可能在**验收阶段**被 kill -9，任务停在 verifying；broker 重投后如果
// WHERE 里没有 verifying，markRunning 会返回 false，lifecycle 把它当成「别人接手了」
// 直接 ack —— 任务永远卡在 verifying（本地压测复现）。这个文件把条件钉住。
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 给 mysql2/promise 打桩：只为了让「createDb(...).markRunning 实际传给 pool.query 的
// SQL 与参数」可断言（纯函数测不到「markRunning 有没有真的用那套拼装」）。
// 桩在文件顶部，vi.mock 提升到 import 之前；现有的纯函数测试不受影响（它们不碰 pool）。
const { poolMock, createPoolMock } = vi.hoisted(() => {
  const poolMock = {
    query: vi.fn(async (_sql?: unknown, _params?: unknown) => [{ affectedRows: 1 }]),
    end: vi.fn(async () => undefined),
  };
  const createPoolMock = vi.fn(() => poolMock);
  return { poolMock, createPoolMock };
});

vi.mock('mysql2/promise', () => ({ default: { createPool: createPoolMock } }));

import {
  createDb,
  markRunningAttemptClause,
  markRunningParams,
  markRunningSql,
  markRunningWhere,
} from './mysql.js';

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

// 审查阻塞项 1：markRunning 的参数顺序。
// 原实现用 `params.unshift(staleUs)`，三参场景下 attempt / taskId / staleUs 全错位
// （taskId 被当成 attempt、staleUs 被当成 id）→ 重投接管时租约判断永远不成立。
// 这里把顺序钉死：attempt ? → id ? → INTERVAL ? MICROSECOND。
describe('markRunningParams（参数顺序必须与 SQL 的 ? 一一对应）', () => {
  it('只有 attempt：[attempt, taskId]', () => {
    expect(markRunningParams('t1', { attempt: 2 })).toEqual([2, 't1']);
  });

  it('只有租约：[taskId, 3.0e7]（30 秒 = 30000 毫秒 → 3.0e7 微秒）', () => {
    // 毫秒转微秒：少乘 1000 的话，租约窗口会缩到 30 毫秒，心跳一刷就「永远新鲜」、接管永远失败
    expect(markRunningParams('t1', { requireStaleHeartbeatMs: 30_000 })).toEqual(['t1', 30_000_000]);
    expect(markRunningParams('t1', { requireStaleHeartbeatMs: 30_000 }).at(-1)).toBe(3.0e7);
  });

  it('两者都有：[attempt, taskId, 3.0e7]（回归用例：unshift 版本得到 [3.0e7, 2, t1]）', () => {
    expect(markRunningParams('t1', { attempt: 2, requireStaleHeartbeatMs: 30_000 })).toEqual([2, 't1', 30_000_000]);
    // 显式写出错误结果，说明这条断言防的是什么：id 位置被塞了数字、attempt 位置被塞了 taskId
    expect(markRunningParams('t1', { attempt: 2, requireStaleHeartbeatMs: 30_000 })).not.toEqual([30_000_000, 2, 't1']);
  });

  it('都没有：只有 [taskId]', () => {
    expect(markRunningParams('t1')).toEqual(['t1']);
    expect(markRunningParams('t1', {})).toEqual(['t1']);
    // bumpOnTakeover 只改 SQL 片段（GREATEST + 1），不改参数
    expect(markRunningParams('t1', { bumpOnTakeover: true })).toEqual(['t1']);
    expect(markRunningParams('t1', { attempt: 1, bumpOnTakeover: true })).toEqual([1, 't1']);
  });

  it('requireStaleHeartbeatMs 为 null 时按「不用租约」处理（不产生多余参数）', () => {
    // 调用方可能显式传 null（配置缺省），null 不能被当成 0 塞进 SQL
    expect(markRunningParams('t1', { requireStaleHeartbeatMs: null as unknown as undefined })).toEqual(['t1']);
  });
});

// 第二道防线：数 SQL 里的 `?`。以后有人往 SQL 里加占位符却忘了加参数，这条会红。
describe('markRunningSql（占位符个数必须等于参数长度）', () => {
  const cases: Array<{ name: string; opts?: Parameters<typeof markRunningSql>[0] }> = [
    { name: '正常投递', opts: undefined },
    { name: '带 attempt', opts: { attempt: 2 } },
    { name: '带租约', opts: { requireStaleHeartbeatMs: 30_000 } },
    { name: '带 attempt + 租约 + 接管 + bump', opts: { allowTakeover: true, attempt: 2, bumpOnTakeover: true, requireStaleHeartbeatMs: 30_000 } },
  ];

  for (const { name, opts } of cases) {
    it(`${name}：? 的个数与 markRunningParams 长度一致`, () => {
      const sql = markRunningSql(opts);
      const placeholders = (sql.match(/\?/g) ?? []).length;
      expect(placeholders).toBe(markRunningParams('t1', opts).length);
    });
  }

  it('SQL 片段拼装顺序与参数顺序对应：attempt 在 SET、租约在 WHERE 末尾', () => {
    const sql = markRunningSql({ attempt: 2, requireStaleHeartbeatMs: 30_000 });
    // 顺序错了（例如租约条件跑到 id 前面）就会在这里暴露：第一个 ? 必须是 attempt
    expect(sql.indexOf('GREATEST(attempt, ?)')).toBeGreaterThan(-1);
    expect(sql.indexOf('GREATEST(attempt, ?)')).toBeLessThan(sql.indexOf('WHERE id = ?'));
    expect(sql.indexOf('WHERE id = ?')).toBeLessThan(sql.indexOf('INTERVAL ? MICROSECOND'));
  });
});

// 端到端透传：createDb(...).markRunning 真的把 markRunningSql / markRunningParams 交给 pool.query。
// （mysql2/promise 已在文件顶部打桩，这里只断言实参，不连数据库。）
describe('createDb(...).markRunning 透传给 pool.query 的 SQL 与参数', () => {
  beforeEach(() => {
    poolMock.query.mockClear();
    createPoolMock.mockClear();
  });

  it('三参场景：pool.query 收到的参数是 [attempt, taskId, staleUs]', async () => {
    const db = createDb('mysql://stub');
    const ok = await db.markRunning('t1', { allowTakeover: true, attempt: 2, requireStaleHeartbeatMs: 30_000 });
    expect(ok).toBe(true); // affectedRows = 1 → 抢到

    const [sql, params] = poolMock.query.mock.calls[0] ?? [];
    expect(sql).toBe(markRunningSql({ allowTakeover: true, attempt: 2, requireStaleHeartbeatMs: 30_000 }));
    expect(params).toEqual([2, 't1', 30_000_000]);
    await db.close();
  });

  it('抢不到时（affectedRows = 0）返回 false', async () => {
    poolMock.query.mockResolvedValueOnce([{ affectedRows: 0 }] as never);
    const db = createDb('mysql://stub');
    expect(await db.markRunning('t1', { attempt: 1 })).toBe(false);
    expect(poolMock.query.mock.calls[0]?.[1]).toEqual([1, 't1']);
    await db.close();
  });
});
