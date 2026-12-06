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
  memDeltaBetween,
  OP_KINDS,
  resolveDetail,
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
    ).toEqual({ cpuMs: 1000, memPeakBytes: 200, memDeltaBytes: 100, wallMs: 1000 });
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

// 迁移 013：mem_peak_bytes 是累计峰值（单调不减），所以「这一步自己用了多少」要看 delta。
describe('memDeltaBetween（验收段自己涨了多少）', () => {
  it('两端都读到 → 差值', () => {
    expect(memDeltaBetween(100_000_000, 536_870_912)).toBe(436_870_912);
  });

  it('没涨是有效值 0（不是 null）', () => {
    expect(memDeltaBetween(536_870_912, 536_870_912)).toBe(0);
  });

  it('任一端读不到 → null', () => {
    expect(memDeltaBetween(null, 100)).toBeNull();
    expect(memDeltaBetween(100, null)).toBeNull();
    expect(memDeltaBetween(null, null)).toBeNull();
  });

  it('end < start（换了沙箱 / 计数器重置）→ null，不记负数', () => {
    expect(memDeltaBetween(200, 100)).toBeNull();
  });

  it('非有限数 → null', () => {
    expect(memDeltaBetween(Number.NaN, 100)).toBeNull();
    expect(memDeltaBetween(100, Number.POSITIVE_INFINITY)).toBeNull();
  });
});

// 2026-12-06：verify_* 的 detail 原来恒为 NULL，线上查不出「为什么失败」。
describe('detail 函数：把失败原因写进 task_ops（内存顶格调查）', () => {
  it('resolveDetail：字符串原样、null 原样、函数用 result + error 求值', () => {
    const warns: string[] = [];
    const logger = { warn: (m: string) => warns.push(m) };
    expect(resolveDetail(undefined, 'r', null, 'verify_browser', logger)).toBeNull();
    expect(resolveDetail('固定说明', 'r', null, 'verify_browser', logger)).toBe('固定说明');
    expect(resolveDetail((r) => `结果=${String(r)}`, 'ok', null, 'verify_browser', logger)).toBe('结果=ok');
    expect(resolveDetail((_r, e) => `错误=${(e as Error).message}`, 'ok', new Error('起不来'), 'verify_browser', logger))
      .toBe('错误=起不来');
  });

  it('detail 函数抛错只 warn，返回 null（不影响任务）', () => {
    const warns: string[] = [];
    const logger = { warn: (m: string) => warns.push(m) };
    const out = resolveDetail(() => { throw new Error('函数炸了'); }, 'r', null, 'verify_browser', logger);
    expect(out).toBeNull();
    expect(warns.some((w) => w.includes('detail'))).toBe(true);
  });

  it('withOp：fn 抛错时 detail 能拿到异常文本，且落库为 ok=false', async () => {
    const { recorder, written } = harness();
    const { sandbox } = fakeSandbox([{ cpuUseMicros: 0, memPeakBytes: null }]);

    await expect(
      recorder.withOp(
        { taskId: 't', kind: 'verify_browser', sandbox, detail: (_r, e) => (e as Error).message },
        async () => {
          throw new Error('验收脚本执行失败（exit 1）：VERIFY_ERROR');
        },
      ),
    ).rejects.toThrow('验收脚本执行失败');

    expect(written[0]).toMatchObject({ ok: false, detail: '验收脚本执行失败（exit 1）：VERIFY_ERROR' });
  });

  it('withOp：页面不合格时 detail 能拿到返回值里的第一条 failed check', async () => {
    const { recorder, written } = harness();
    const { sandbox } = fakeSandbox([{ cpuUseMicros: 0, memPeakBytes: null }]);

    await recorder.withOp(
      {
        taskId: 't',
        kind: 'verify_browser',
        sandbox,
        ok: (r) => (r as { ok: boolean }).ok,
        detail: (r) => (r as { checks: Array<{ name: string; ok: boolean }> }).checks.find((c) => !c.ok)?.name ?? null,
      },
      async () => ({ ok: false, checks: [{ name: 'verify.desktop.open', ok: true }, { name: 'verify.mobile.overflow', ok: false }] }),
    );

    expect(written[0]).toMatchObject({ ok: false, detail: 'verify.mobile.overflow' });
  });

  it('withOp：通过时 detail 返回 null（不往库里塞无用信息）', async () => {
    const { recorder, written } = harness();
    const { sandbox } = fakeSandbox([{ cpuUseMicros: 0, memPeakBytes: null }]);

    await recorder.withOp(
      { taskId: 't', kind: 'verify_browser', sandbox, detail: () => null },
      async () => ({ ok: true, checks: [] }),
    );

    expect(written[0]).toMatchObject({ ok: true, detail: null });
  });

  it('落库前统一截断到 200 字（detail 函数返回长文本也一样）', async () => {
    const { recorder, written } = harness();
    const { sandbox } = fakeSandbox([{ cpuUseMicros: 0, memPeakBytes: null }]);

    await recorder.withOp(
      { taskId: 't', kind: 'verify_browser', sandbox, detail: () => 'x'.repeat(500) },
      async () => 'ok',
    );

    expect(written[0]!.detail!.length).toBeLessThanOrEqual(EXEC_DETAIL_MAX_CHARS);
  });
});

// 迁移 013：把 start 的峰值也落库（事后能核对 delta 是否可信）。
describe('withOp / recordOp 落库内存基线', () => {
  it('withOp：memStartPeakBytes 是 start 的 peak，memDeltaBytes 是差值', async () => {
    const { recorder, written } = harness();
    const { sandbox } = fakeSandbox([
      { cpuUseMicros: 1_000_000, memPeakBytes: 300_000_000 },
      { cpuUseMicros: 2_000_000, memPeakBytes: 536_870_912 },
    ]);

    await recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox }, async () => 'ok');

    expect(written[0]).toMatchObject({
      memPeakBytes: 536_870_912,
      memStartPeakBytes: 300_000_000,
      memDeltaBytes: 236_870_912,
    });
  });

  it('withOp：start 读不到 → 两列都 null，end 的累计峰值照常记', async () => {
    const { recorder, written } = harness();
    const { sandbox } = fakeSandbox([{ cpuUseMicros: null, memPeakBytes: null }, { cpuUseMicros: 5, memPeakBytes: 400 }]);

    await recorder.withOp({ taskId: 't', kind: 'verify_browser', sandbox }, async () => 'ok');

    expect(written[0]).toMatchObject({ memPeakBytes: 400, memStartPeakBytes: null, memDeltaBytes: null });
  });

  it('recordOp：没传 start / end 时两列都是 null（老调用方不受影响）', async () => {
    const { recorder, written } = harness();
    await recorder.recordOp({ taskId: 't', kind: 'exec_heavy', wallMs: 6000 });
    expect(written[0]).toMatchObject({ memStartPeakBytes: null, memDeltaBytes: null });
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
