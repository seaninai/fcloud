// 重活令牌接入 ops.withOp 的单测（开关默认关闭 → 行为与接入前一字不差）。
//
// 覆盖：
//   1. 不传 heavyGate（= 开关关闭）→ 完全不申请令牌，行为与接入前一样
//   2. 传了 heavyGate → 跑 fn 前后各申请 / 归还一次，且只对 isHeavy 的 kind 生效
//   3. 拿不到令牌（HeavyBusyError）→ 不执行 fn，错误原样向上抛（2026-12 删了降级后门）
//   4. 归还抛错 → 不影响结果（fn 的异常与返回值原样透传）
//   5. fn 抛错时也要归还令牌（否则份额泄漏）
//   6. 令牌排队耗时（迁移 008）：拿到 / 立刻拿 / 非重活 三种
import { describe, expect, it, vi } from 'vitest';
import { createOpsRecorder, HEAVY_WAIT_NOTIFY_MS, type OpsHeavyGate } from './ops.js';
import { HeavyBusyError } from '../queue/heavy-token.js';
import type { Db } from '../db/mysql.js';
import { makeFakeSandbox } from './fake-sandbox.js';

interface Written {
  kind: string;
  ok: boolean;
  tokenWaitMs?: number | null;
  tokenDegraded?: boolean;
}

function harness() {
  const written: Written[] = [];
  const db = {
    async insertTaskOp(op: Written) {
      written.push(op);
    },
  } as unknown as Pick<Db, 'insertTaskOp'>;
  return { db, written };
}

/** 记录申请 / 归还次数与 kind 的假闸门。 */
function fakeGate(opts: {
  heavy?: string[];
  /** 2026-12：拿不到令牌 = 抛 HeavyBusyError（以前是 return null 降级跑）。 */
  grant?: boolean;
  throwOnAcquire?: boolean;
  throwOnRelease?: boolean;
} = {}) {
  const heavy = new Set(opts.heavy ?? ['verify_browser', 'verify_document', 'render_video']);
  const calls: Array<{ op: 'acquire' | 'release'; kind: string }> = [];
  const gate: OpsHeavyGate = {
    isHeavy: (kind) => heavy.has(kind),
    async acquire(kind) {
      calls.push({ op: 'acquire', kind });
      if (opts.throwOnAcquire) throw new Error('模拟令牌系统挂了');
      // 2026-12：拿不到就**抛**（闸门已经没有「返回 null 就放行」这条路了）
      if (opts.grant === false) throw new HeavyBusyError({ kind, waitedMs: 600_000 });
      return async () => {
        calls.push({ op: 'release', kind });
        if (opts.throwOnRelease) throw new Error('模拟归还得失败');
      };
    },
  };
  return { gate, calls };
}

const { sandbox } = makeFakeSandbox({ sampleUsage: () => ({ cpuUseMicros: 1, memPeakBytes: 1 }) });

describe('gateKind：令牌按哪一类算与落库的 kind 解耦（削峰 3.2）', () => {
  it('kind=exec_heavy + gateKind=exec_build → 按 exec_build 拿令牌，落库仍是 exec_heavy', async () => {
    const { db, written } = harness();
    const { gate, calls } = fakeGate({ heavy: ['exec_build'] });
    const logs: string[] = [];
    const recorder = createOpsRecorder(db, { warn() {}, info: (m) => logs.push(m) }, gate);

    await recorder.withOp({ taskId: 't', kind: 'exec_heavy', gateKind: 'exec_build', sandbox }, async () => 'ok');

    expect(calls).toEqual([{ op: 'acquire', kind: 'exec_build' }, { op: 'release', kind: 'exec_build' }]);
    expect(written[0]?.kind).toBe('exec_heavy');
    expect(written[0]?.tokenDegraded).toBe(false);
    expect(logs[0]).toMatch(/kind=exec_build /);
  });

  it('不传 gateKind：exec_heavy 本身不占令牌（行为与以前一样）', async () => {
    const { db } = harness();
    const { gate, calls } = fakeGate({ heavy: ['exec_build'] });
    const recorder = createOpsRecorder(db, { warn() {} }, gate);
    await recorder.withOp({ taskId: 't', kind: 'exec_heavy', sandbox }, async () => 'ok');
    expect(calls).toEqual([]);
  });
});

describe('heavy_wait 观测行（压测脚本按它算排队时间 / 降级次数）', () => {
  it('拿到令牌：一行一个重活，带 task / kind / wait_ms / outcome', async () => {
    const { db } = harness();
    const { gate } = fakeGate();
    const logs: string[] = [];
    const recorder = createOpsRecorder(db, { warn() {}, info: (m) => logs.push(m) }, gate);

    await recorder.withOp({ taskId: 'task-42', kind: 'render_video', sandbox }, async () => 'ok');

    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^heavy_wait task=task-42 kind=render_video wait_ms=\d+ outcome=acquired$/);
  });

  it('拿不到令牌（抛 HeavyBusyError）→ 直接向上抛，不执行 fn', async () => {
    const { db, written } = harness();
    const { gate } = fakeGate({ grant: false });
    const logs: string[] = [];
    const recorder = createOpsRecorder(db, { warn() {}, info: (m) => logs.push(m) }, gate);

    // 2026-12：不再降级跑 fn —— 拿不到就抛，由 lifecycle 存检查点重排
    await expect(
      recorder.withOp({ taskId: 'task-7', kind: 'verify_document', sandbox }, async () => 'ok'),
    ).rejects.toThrow(HeavyBusyError);

    // 拿不到时不打 acquired 观测行（那一行只在真拿到时写）
    expect(logs).toHaveLength(0);
    // 也没执行 fn，所以没有 task_ops 行
    expect(written).toHaveLength(0);
  });

  it('非重活 kind 不打这一行（verify_video / exec_heavy 不占份额）', async () => {
    const { db } = harness();
    const { gate } = fakeGate();
    const logs: string[] = [];
    const recorder = createOpsRecorder(db, { warn() {}, info: (m) => logs.push(m) }, gate);

    await recorder.withOp({ taskId: 't', kind: 'verify_video', sandbox }, async () => 'ok');
    await recorder.withOp({ taskId: 't', kind: 'exec_heavy', sandbox }, async () => 'ok');

    expect(logs).toEqual([]);
  });
});

describe('开关关闭（不传 heavyGate）：行为与接入前一字不差', () => {
  it('完全不申请令牌，只记一行 ops', async () => {
    const { db, written } = harness();
    const recorder = createOpsRecorder(db);
    const result = await recorder.withOp(
      { taskId: 't', kind: 'verify_browser', sandbox },
      async () => 'report',
    );
    expect(result).toBe('report');
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ kind: 'verify_browser', ok: true });
  });

  // 迁移 008：开关关闭时 token_wait_ms 必须是 NULL（不适用），不是 0
  it('开关关闭 → tokenWaitMs 为 null、tokenDegraded 为 false', async () => {
    const { db, written } = harness();
    const recorder = createOpsRecorder(db);
    await recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox }, async () => 'ok');
    expect(written[0]!.tokenWaitMs).toBeNull();
    expect(written[0]!.tokenDegraded).toBe(false);
  });
});

describe('令牌排队耗时 / 降级（迁移 008）', () => {
  it('拿到令牌：记录排队耗时，degraded = false', async () => {
    const { db, written } = harness();
    // 闸门里故意等 20ms，模拟「真的排了一小会儿队」
    const gate: OpsHeavyGate = {
      isHeavy: () => true,
      async acquire() {
        await new Promise((r) => setTimeout(r, 20));
        return async () => {};
      },
    };
    const recorder = createOpsRecorder(db, { warn() {} }, gate);
    await recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox }, async () => 'ok');

    const row = written[0]!;
    expect(row.tokenDegraded).toBe(false);
    expect(row.tokenWaitMs).not.toBeNull();
    expect(row.tokenWaitMs!).toBeGreaterThanOrEqual(15); // 计时覆盖 acquire 本身
    expect(row.tokenWaitMs!).toBeLessThan(200); // 只包 acquire，不把采样 / fn 算进去
  });

  it('立刻就拿到：记录 0（0 是有效样本，不是「不适用」）', async () => {
    const { db, written } = harness();
    const gate: OpsHeavyGate = { isHeavy: () => true, async acquire() { return async () => {}; } };
    const recorder = createOpsRecorder(db, { warn() {} }, gate);
    await recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox }, async () => 'ok');
    // acquire 立即返回时通常记 0。CI 上机器繁忙时 Date.now() 可能跨 1ms，
    // 断言严格等于 0 会偶发失败（曾经红过 main），所以放宽到「几乎为 0」；
    // 仍然断言不是 null —— 「0 是有效样本、不是不适用」这条语义不能丢。
    expect(written[0]!.tokenWaitMs).not.toBeNull();
    expect(written[0]!.tokenWaitMs!).toBeLessThan(20);
    expect(written[0]!.tokenDegraded).toBe(false);
  });

  it('等超时（抛 HeavyBusyError）：不执行 fn、不记 task_ops，错误原样向上抛', async () => {
    const { db, written } = harness();
    const gate: OpsHeavyGate = {
      isHeavy: () => true,
      async acquire() {
        await new Promise((r) => setTimeout(r, 20));
        throw new HeavyBusyError({ kind: 'render_video', waitedMs: 600_000 });
      },
    };
    const recorder = createOpsRecorder(db, { warn() {} }, gate);
    // 2026-12：不再降级跑 fn
    await expect(recorder.withOp({ taskId: 't', kind: 'render_video', sandbox }, async () => 'ok'))
      .rejects.toThrow(HeavyBusyError);
    expect(written).toHaveLength(0);
  });

  it('申请抛错（令牌系统挂了）：原样向上抛，不降级跑 fn', async () => {
    const { db, written } = harness();
    const gate: OpsHeavyGate = {
      isHeavy: () => true,
      async acquire() {
        throw new Error('Redis 挂了');
      },
    };
    const recorder = createOpsRecorder(db, { warn() {} }, gate);
    // 2026-12：闸门报错 = 拿不准 → 不放行，让上层重排（不再当降级）
    await expect(recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox }, async () => 'ok'))
      .rejects.toThrow('Redis 挂了');
    expect(written).toHaveLength(0);
  });

  it('非重活 kind：不申请令牌，tokenWaitMs 为 null', async () => {
    const { db, written } = harness();
    const gate: OpsHeavyGate = { isHeavy: () => false, async acquire() { return async () => {}; } };
    const recorder = createOpsRecorder(db, { warn() {} }, gate);
    await recorder.withOp({ taskId: 't', kind: 'verify_video', sandbox }, async () => 'ok');
    expect(written[0]!.tokenWaitMs).toBeNull();
    expect(written[0]!.tokenDegraded).toBe(false);
  });
});

describe('开关打开：过闸门', () => {
  it('重活 kind 申请并归还一次令牌', async () => {
    const { db, written } = harness();
    const { gate, calls } = fakeGate();
    const recorder = createOpsRecorder(db, { warn() {} }, gate);

    const result = await recorder.withOp(
      { taskId: 't', kind: 'verify_browser', sandbox },
      async () => 'report',
    );

    expect(result).toBe('report');
    expect(calls).toEqual([
      { op: 'acquire', kind: 'verify_browser' },
      { op: 'release', kind: 'verify_browser' },
    ]);
    expect(written).toHaveLength(1);
  });

  it('非重活 kind（verify_video / exec_heavy）不过闸门', async () => {
    const { db } = harness();
    const { gate, calls } = fakeGate();
    const recorder = createOpsRecorder(db, { warn() {} }, gate);

    await recorder.withOp({ taskId: 't', kind: 'verify_video', sandbox }, async () => 'ok');
    await recorder.withOp({ taskId: 't', kind: 'exec_heavy', sandbox }, async () => 'ok');

    expect(calls).toHaveLength(0);
  });

  it('拿不到令牌（抛 HeavyBusyError）→ 不执行 fn、不记 task_ops，错误原样抛给上层', async () => {
    const { db, written } = harness();
    const { gate } = fakeGate({ grant: false });
    const recorder = createOpsRecorder(db, { warn() {} }, gate);

    // 2026-12：闸门不再有「返回 null 就放行」的后门
    await expect(recorder.withOp({ taskId: 't', kind: 'render_video', sandbox }, async () => 'ok'))
      .rejects.toThrow(HeavyBusyError);
    expect(written).toHaveLength(0);
  });

  it('申请令牌抛错 → 原样向上抛，不执行 fn（拿不准就不放行）', async () => {
    const { db, written } = harness();
    const { gate } = fakeGate({ throwOnAcquire: true });
    const recorder = createOpsRecorder(db, { warn() {} }, gate);

    await expect(recorder.withOp({ taskId: 't', kind: 'verify_document', sandbox }, async () => 42))
      .rejects.toThrow('模拟令牌系统挂了');
    expect(written).toHaveLength(0);
  });

  it('归还抛错 → 不影响结果（租约到期会自动回收）', async () => {
    const { db } = harness();
    const { gate } = fakeGate({ throwOnRelease: true });
    const recorder = createOpsRecorder(db, { warn() {} }, gate);

    const result = await recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox }, async () => 'ok');
    expect(result).toBe('ok');
  });

  it('fn 抛错时也要归还令牌（否则份额泄漏），异常原样抛给上层', async () => {
    const { db, written } = harness();
    const { gate, calls } = fakeGate();
    const recorder = createOpsRecorder(db, { warn() {} }, gate);

    await expect(
      recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox }, async () => {
        throw new Error('验收脚本崩了');
      }),
    ).rejects.toThrow('验收脚本崩了');

    // 归还发生在 finally 里：必须有一次 release
    expect(calls).toEqual([
      { op: 'acquire', kind: 'verify_browser' },
      { op: 'release', kind: 'verify_browser' },
    ]);
    // 仍然记了一行 ok=false
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ kind: 'verify_browser', ok: false });
  });
});

describe('重活排队提示（3.5.1）', () => {
  const slowGate = (delayMs: number): OpsHeavyGate => ({
    isHeavy: () => true,
    acquire: () => new Promise((r) => setTimeout(() => r(async () => {}), delayMs)),
  });

  it('排队超过 2 秒 → 提示一次', async () => {
    vi.useFakeTimers();
    try {
      const { db } = harness();
      const recorder = createOpsRecorder(db, { warn() {} }, slowGate(HEAVY_WAIT_NOTIFY_MS + 3000));
      let notified = 0;
      const p = recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox, onQueueWait: () => { notified += 1; } }, async () => 'ok');
      await vi.advanceTimersByTimeAsync(HEAVY_WAIT_NOTIFY_MS + 3000);
      expect(await p).toBe('ok');
      expect(notified).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('立刻拿到令牌 → 不提示', async () => {
    vi.useFakeTimers();
    try {
      const { db } = harness();
      const recorder = createOpsRecorder(db, { warn() {} }, slowGate(10));
      let notified = 0;
      const p = recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox, onQueueWait: () => { notified += 1; } }, async () => 'ok');
      await vi.advanceTimersByTimeAsync(HEAVY_WAIT_NOTIFY_MS * 3);
      expect(await p).toBe('ok');
      expect(notified).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
