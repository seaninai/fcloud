// 重活记录器（issue #115）的单测。
//
// 重点覆盖 issue 第 6 条「采样和落库失败绝不能让任务失败」与第 3 条的 exec_heavy 口径：
//   1. withOp：fn 正常返回 → 记一行；fn 抛错 → 记一行 ok=false 且原样抛出
//   2. 采样抛错 / 沙箱没有 sampleUsage → 三项记 null，任务不受影响
//   3. 落库抛错 → 只 warn，withOp 的返回值 / 异常原样透传
//   4. exec_heavy 阈值严格大于 5 秒；命令文本压成一行、截断到 200 字
//   5. 两次采样做差得 cpu_ms；mem 取结束时的 memory.peak
import { describe, expect, it, vi } from 'vitest';
import {
  EXEC_DETAIL_MAX_CHARS,
  EXEC_HEAVY_THRESHOLD_MS,
  buildOpMetrics,
  compactCommand,
  createOpsRecorder,
  isHeavyExec,
  OP_KINDS,
  type OpKind,
} from './ops.js';
import type { Db } from '../db/mysql.js';

type InsertedOp = Parameters<Db['insertTaskOp']>[0];

interface Harness {
  recorder: ReturnType<typeof createOpsRecorder>;
  written: InsertedOp[];
  warns: string[];
  db: Pick<Db, 'insertTaskOp'>;
}

/** 假 db：记下写得进去的行；`failWrite` 让插入抛错。 */
function harness(opts: { failWrite?: boolean } = {}): Harness {
  const written: InsertedOp[] = [];
  const warns: string[] = [];
  const db = {
    async insertTaskOp(op: InsertedOp) {
      if (opts.failWrite) throw new Error('模拟落库失败');
      written.push(op);
    },
  } as Pick<Db, 'insertTaskOp'>;
  const recorder = createOpsRecorder(db, { warn: (m) => warns.push(m) });
  return { recorder, written, warns, db };
}

/** 假沙箱：samples 依次返回，用完了重复最后一个；`throwOnSample` 让采样抛错。 */
function fakeSandbox(samples: Array<{ cpuUseMicros: number | null; memPeakBytes: number | null }>, opts: {
  throwOnSample?: boolean;
  noMethod?: boolean;
} = {}) {
  let calls = 0;
  const sandbox: { sampleUsage?(): Promise<{ cpuUseMicros: number | null; memPeakBytes: number | null }> } = {
    async sampleUsage() {
      if (opts.throwOnSample) throw new Error('模拟沙箱已崩');
      const sample = samples[Math.min(calls, samples.length - 1)]!;
      calls += 1;
      return sample;
    },
  };
  if (opts.noMethod) delete sandbox.sampleUsage;
  return { sandbox, calls: () => calls };
}

describe('withOp：前后各采一次、执行结果原样透传', () => {
  it('正常返回：记一行，cpu 为前后采样之差、mem 取结束时', async () => {
    const { recorder, written } = harness();
    const { sandbox, calls } = fakeSandbox([
      { cpuUseMicros: 1_000_000, memPeakBytes: null },
      { cpuUseMicros: 4_000_000, memPeakBytes: 536_870_912 },
    ]);

    const value = await recorder.withOp(
      { taskId: 'task-1', kind: 'verify_browser', sandbox },
      async () => '报告',
    );

    expect(value).toBe('报告');
    expect(calls()).toBe(2); // 前后各一次
    expect(written).toHaveLength(1);    expect(written[0]).toMatchObject({
      taskId: 'task-1',
      kind: 'verify_browser',
      cpuMs: 3000,
      memPeakBytes: 536_870_912,
      ok: true,
    });
    expect(written[0]!.wallMs).toBeGreaterThanOrEqual(0);
  });

  it('fn 抛错：记一行 ok=false，异常原样抛给调用方（任务该重试还重试）', async () => {
    const { recorder, written } = harness();
    const { sandbox } = fakeSandbox([{ cpuUseMicros: 0, memPeakBytes: null }]);

    await expect(
      recorder.withOp({ taskId: 'task-1', kind: 'verify_video', sandbox }, async () => {
        throw new Error('ffprobe 挂了');
      }),
    ).rejects.toThrow('ffprobe 挂了');

    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ kind: 'verify_video', ok: false });
  });

  it('ok 传函数：按返回值判断（验收报告不通过时 ok=false）', async () => {
    const { recorder, written } = harness();
    const { sandbox } = fakeSandbox([{ cpuUseMicros: 0, memPeakBytes: null }]);

    await recorder.withOp(
      { taskId: 't', kind: 'verify_document', sandbox, ok: (r) => (r as { ok: boolean }).ok },
      async () => ({ ok: false, summary: '页面溢出了' }),
    );

    expect(written[0]).toMatchObject({ kind: 'verify_document', ok: false });
  });

  it('采样抛错 → 三项记 null，任务不受影响（fn 正常返回）', async () => {
    const { recorder, written, warns } = harness();
    const { sandbox } = fakeSandbox([], { throwOnSample: true });

    const value = await recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox }, async () => 'ok');

    expect(value).toBe('ok');
    expect(written[0]).toMatchObject({ cpuMs: null, memPeakBytes: null });
    // wall 与采样无关，照常记
    expect(written[0]!.wallMs).not.toBeNull();
    expect(warns.length).toBeGreaterThanOrEqual(1);
    expect(warns[0]).toContain('采样失败');
  });

  it('沙箱没有 sampleUsage（老驱动）→ 三项记 null，不报错', async () => {
    const { recorder, written } = harness();
    const { sandbox } = fakeSandbox([{ cpuUseMicros: 1, memPeakBytes: 1 }], { noMethod: true });

    await recorder.withOp({ taskId: 't', kind: 'verify_video', sandbox }, async () => 'ok');

    expect(written[0]).toMatchObject({ cpuMs: null, memPeakBytes: null });
  });

  it('落库抛错 → 只 warn，返回值原样透传（不把任务判失败）', async () => {
    const { recorder, warns } = harness({ failWrite: true });
    const { sandbox } = fakeSandbox([{ cpuUseMicros: 0, memPeakBytes: null }]);

    const value = await recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox }, async () => 42);

    expect(value).toBe(42);
    expect(warns.some((m) => m.includes('落库') || m.includes('记录'))).toBe(true);
  });

  it('落库抛错 + fn 也抛错 → 抛的是 fn 的错误（不是落库的）', async () => {
    const { recorder } = harness({ failWrite: true });
    const { sandbox } = fakeSandbox([{ cpuUseMicros: 0, memPeakBytes: null }]);

    await expect(
      recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox }, async () => {
        throw new Error('验收脚本退出码 1');
      }),
    ).rejects.toThrow('验收脚本退出码 1');
  });
});

describe('recordOp：从不抛（Codex 的 render_video 会直接调它）', () => {
  it('正常写入', async () => {
    const { recorder, written } = harness();
    await recorder.recordOp({
      taskId: 't',
      kind: 'render_video',
      start: { cpuUseMicros: 2_000_000, memPeakBytes: null },
      end: { cpuUseMicros: 9_000_000, memPeakBytes: 1_073_741_824 },
      wallMs: 12_000,
      ok: true,
    });
    expect(written[0]).toMatchObject({ kind: 'render_video', cpuMs: 7000, memPeakBytes: 1_073_741_824, wallMs: 12_000 });
  });

  it('落库失败不抛（只 warn）', async () => {
    const { recorder, warns } = harness({ failWrite: true });
    await expect(recorder.recordOp({ taskId: 't', kind: 'render_video', wallMs: 1 })).resolves.toBeUndefined();
    expect(warns[0]).toContain('不影响任务');
  });

  it('不传 start / end：三项 null，仍写一行', async () => {
    const { recorder, written } = harness();
    await recorder.recordOp({ taskId: 't', kind: 'exec_heavy', wallMs: 6000 });
    expect(written[0]).toMatchObject({ cpuMs: null, memPeakBytes: null, wallMs: 6000 });
  });

  it('同时传 start / end 但 cpu 读不到 → cpuMs null，mem 仍取 end', async () => {
    const { recorder, written } = harness();
    await recorder.recordOp({
      taskId: 't',
      kind: 'verify_video',
      start: { cpuUseMicros: null, memPeakBytes: null },
      end: { cpuUseMicros: null, memPeakBytes: 2048 },
      wallMs: 100,
    });
    expect(written[0]).toMatchObject({ cpuMs: null, memPeakBytes: 2048 });
  });
});

describe('exec_heavy 的口径（issue 第 3 条）', () => {
  it('阈值严格大于 5 秒：正好 5000ms 不算', () => {
    expect(isHeavyExec(EXEC_HEAVY_THRESHOLD_MS)).toBe(false);
    expect(isHeavyExec(EXEC_HEAVY_THRESHOLD_MS + 1)).toBe(true);
    expect(isHeavyExec(999)).toBe(false);
  });

  it('非法耗时不算重活（不写库）', () => {
    expect(isHeavyExec(Number.NaN)).toBe(false);
    expect(isHeavyExec(Number.POSITIVE_INFINITY)).toBe(false);
  });

  it('命令文本压成一行并截断到 200 字', () => {
    const long = 'npm run build\n'.repeat(40);
    const compacted = compactCommand(long);
    expect(compacted.length).toBeLessThanOrEqual(EXEC_DETAIL_MAX_CHARS);
    expect(compacted).not.toContain('\n');
    expect(compacted.endsWith('…')).toBe(true);
  });

  it('短命令原样保留（只压缩空白）', () => {
    expect(compactCommand('  npm   run build  ')).toBe('npm run build');
  });

  it('recordOp 落库前自动截断 detail', async () => {
    const { recorder, written } = harness();
    await recorder.recordOp({ taskId: 't', kind: 'exec_heavy', wallMs: 6000, detail: 'x'.repeat(500) });
    expect(written[0]!.detail!.length).toBeLessThanOrEqual(EXEC_DETAIL_MAX_CHARS);
  });
});

describe('buildOpMetrics', () => {
  it('cpu 由两次采样做差；mem 取 end', () => {
    expect(
      buildOpMetrics({
        start: { cpuUseMicros: 500_000, memPeakBytes: 100 },
        end: { cpuUseMicros: 1_500_000, memPeakBytes: 200 },
        wallMs: 1000,
      }),
    ).toEqual({ cpuMs: 1000, memPeakBytes: 200, wallMs: 1000 });
  });

  it('计数回绕（end < start）→ cpuMs null', () => {
    expect(buildOpMetrics({ start: { cpuUseMicros: 900, memPeakBytes: null }, end: { cpuUseMicros: 10, memPeakBytes: null } }).cpuMs)
      .toBeNull();
  });

  it('非法 wallMs → null', () => {
    expect(buildOpMetrics({ wallMs: Number.NaN }).wallMs).toBeNull();
    expect(buildOpMetrics({ wallMs: -5 }).wallMs).toBeNull();
  });
});

describe('OP_KINDS 与迁移的 ENUM 一致（防止代码和 DB 漂移）', () => {
  it('五个 kind 都在', () => {
    const expected: OpKind[] = ['verify_browser', 'verify_document', 'verify_video', 'render_video', 'exec_heavy'];
    expect([...OP_KINDS]).toEqual(expected);
  });
});

// issue #114：render_video 要把这次的 CPU / 内存 / 耗时写进工具返回值，所以 withOp 必须能把
// 实测值回传给调用方 —— 与落库的数值是同一份（同一次 buildOpMetrics）。
describe('onMeasured：把实测值回传给调用方（issue #114）', () => {
  it('回调拿到的就是落库的那三个值', async () => {
    const { recorder, written } = harness();
    const { sandbox } = fakeSandbox([
      { cpuUseMicros: 2_000_000, memPeakBytes: null },
      { cpuUseMicros: 5_500_000, memPeakBytes: 402_653_184 },
    ]);
    const measured: Array<{ cpuMs: number | null; memPeakBytes: number | null; wallMs: number | null }> = [];

    await recorder.withOp(
      { taskId: 'task-1', kind: 'render_video', sandbox, onMeasured: (m) => measured.push(m) },
      async () => 'ok',
    );

    expect(measured).toHaveLength(1);
    expect(measured[0]).toMatchObject({ cpuMs: 3500, memPeakBytes: 402_653_184 });
    expect(typeof measured[0]!.wallMs).toBe('number');
    // 与落库一致
    expect(written[0]).toMatchObject({ cpuMs: measured[0]!.cpuMs, memPeakBytes: measured[0]!.memPeakBytes });
  });

  it('回调抛错只 warn，不影响 fn 的结果与落库', async () => {
    const { recorder, written, warns } = harness();
    const { sandbox } = fakeSandbox([
      { cpuUseMicros: 1_000_000, memPeakBytes: null },
      { cpuUseMicros: 2_000_000, memPeakBytes: null },
    ]);

    const value = await recorder.withOp(
      {
        taskId: 'task-1',
        kind: 'render_video',
        sandbox,
        onMeasured: () => {
          throw new Error('回调炸了');
        },
      },
      async () => '结果还在',
    );

    expect(value).toBe('结果还在');
    expect(written).toHaveLength(1);
    expect(warns.some((w) => w.includes('onMeasured'))).toBe(true);
  });
});
