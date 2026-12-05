// exec 工具的 exec_heavy 记录（issue #115 第 3 条）单测。
//
// 要求：命令耗时超过 5 秒 → 事后补记一行 exec_heavy，命令文本截断到 200 字；
// **执行前后都采样**，采样失败一律记 null；这些都不能影响命令本身的结果。
//
// 用可控时钟模拟「命令跑了 N 毫秒」（不真的 sleep）：假沙箱的 exec 在内部推进时钟，
// 工具的 startedAt 与测量都读同一个被 mock 的 Date.now。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecResult } from '@fcloud/shared';
import { execTool } from './index.js';
import type { SandboxSample } from '../sandbox/usage.js';

interface RecordedOp {
  kind: 'exec_heavy';
  start: SandboxSample | null;
  end: SandboxSample | null;
  wallMs: number;
  ok: boolean;
  detail: string;
}

const DEFAULT_SAMPLES: SandboxSample[] = [
  { cpuUseMicros: 1_000_000, memPeakBytes: null },
  { cpuUseMicros: 7_000_000, memPeakBytes: 402_653_184 },
];

/**
 * 跑一次 exec 工具，返回工具结果与记录到的 ops。
 *
 * 时钟：Date.now 被 mock 成一个可变变量，假 exec 在里面推进，于是工具量到的
 * 「命令耗时」就是我们指定的值——不需要真的等 6 秒。
 */
async function runExecTool(opts: {
  execMs: number;
  exitCode?: number;
  /** 依次返回的采样；用完重复最后一个。Error 表示这次采样抛错。 */
  samples?: Array<SandboxSample | Error>;
  /** 不提供 sampleUsage（模拟老驱动）。 */
  noSample?: boolean;
  /** 不传 recordOp（模拟老调用方）。 */
  noRecordOp?: boolean;
  /** recordOp 本身抛错（验证再兜一层）。 */
  recordOpThrows?: boolean;
}): Promise<{ res: Awaited<ReturnType<typeof execTool.run>>; ops: RecordedOp[] }> {
  const samples = opts.samples ?? DEFAULT_SAMPLES;
  let sampleCalls = 0;
  let clock = 1_000_000;
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock);

  const sandbox: Record<string, unknown> = {
    async exec(): Promise<ExecResult> {
      clock += opts.execMs;
      return { exitCode: opts.exitCode ?? 0, stdout: 'built\n', stderr: '', durationMs: opts.execMs };
    },
  };
  if (!opts.noSample) {
    sandbox.sampleUsage = async (): Promise<SandboxSample> => {
      const next = samples[Math.min(sampleCalls, samples.length - 1)]!;
      sampleCalls += 1;
      if (next instanceof Error) throw next;
      return next;
    };
  }

  const ops: RecordedOp[] = [];
  const ctx: Parameters<typeof execTool.run>[1] = { sandbox: sandbox as never };
  if (!opts.noRecordOp) {
    ctx.recordOp = async (op) => {
      if (opts.recordOpThrows) throw new Error('统计系统挂了');
      ops.push(op as RecordedOp);
    };
  }

  try {
    const res = await execTool.run({ cmd: 'npm run build' }, ctx);
    return { res, ops };
  } finally {
    spy.mockRestore();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('exec_heavy：耗时 >5 秒才记（issue #115 第 3 条）', () => {
  it('耗时 6 秒 → 记一行，前后各采样一次', async () => {
    const { res, ops } = await runExecTool({ execMs: 6_000 });

    expect(res.ok).toBe(true);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: 'exec_heavy', wallMs: 6_000, ok: true, detail: 'npm run build' });
    expect(ops[0]!.start).toEqual(DEFAULT_SAMPLES[0]);
    expect(ops[0]!.end).toEqual(DEFAULT_SAMPLES[1]);
  });

  it('耗时正好 5 秒 → 不记（阈值是「超过」，不是「达到」）', async () => {
    const { ops } = await runExecTool({ execMs: 5_000 });
    expect(ops).toHaveLength(0);
  });

  it('耗时 1 秒 → 不记（短命令不写库）', async () => {
    const { ops } = await runExecTool({ execMs: 1_000 });
    expect(ops).toHaveLength(0);
  });

  it('命令失败但很慢 → 照样记，ok=false', async () => {
    const { ops } = await runExecTool({ execMs: 8_000, exitCode: 2 });
    expect(ops[0]).toMatchObject({ kind: 'exec_heavy', ok: false });
  });

  it('采样抛错 → 记一行但 start / end 都是 null，命令结果不受影响', async () => {
    const { res, ops } = await runExecTool({ execMs: 9_000, samples: [new Error('沙箱已崩')] });
    expect(res.ok).toBe(true);
    expect(ops[0]).toMatchObject({ wallMs: 9_000 });
    expect(ops[0]!.start).toBeNull();
    expect(ops[0]!.end).toBeNull();
  });

  it('沙箱没有 sampleUsage（老驱动）→ 同样记 null，不报错', async () => {
    const { res, ops } = await runExecTool({ execMs: 9_000, noSample: true });
    expect(res.ok).toBe(true);
    expect(ops[0]!.start).toBeNull();
    expect(ops[0]!.end).toBeNull();
  });

  it('没传 recordOp（老调用方）→ 不记录，命令照常执行', async () => {
    const { res, ops } = await runExecTool({ execMs: 20_000, noRecordOp: true });
    expect(res.ok).toBe(true);
    expect(ops).toHaveLength(0);
  });

  it('recordOp 自己抛错 → 命令结果不受影响（exec 工具再兜一层）', async () => {
    const { res } = await runExecTool({ execMs: 7_000, recordOpThrows: true });
    expect(res.ok).toBe(true);
    expect(JSON.parse(res.content).exitCode).toBe(0);
  });
});

describe('exec_heavy 的命令文本', () => {
  it('detail 是原始命令（落库前由 recorder 截断到 200 字）', async () => {
    const { ops } = await runExecTool({ execMs: 6_000 });
    expect(ops[0]!.detail).toBe('npm run build');
  });
});
