// 重活统计（issue #115 第 5 条）的纯函数单测。
//
// 重点是 P90 的口径与 NULL 的处理：
//   - P90 用最近秩法：排序后取第 ceil(0.9*n) 个（1 起）
//   - NULL（读不到的样本）不参与 avg / P90，但**计入 count**
//   - 没有样本的 kind 也输出（前端列固定），avg / p90 都是 null（不是 0）
import { describe, expect, it } from 'vitest';
import { OP_KINDS, summarizeOps, summarizeSamples, toTaskOp, type TaskOpRow } from './admin-ops.js';

describe('summarizeSamples：平均值与 P90', () => {
  it('10 个样本：P90 是第 9 个（最近秩法）', () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const out = summarizeSamples(values);
    expect(out.p90).toBe(9);
    expect(out.avg).toBe(5.5);
  });

  it('1 个样本：avg 与 p90 都是它', () => {
    expect(summarizeSamples([42])).toEqual({ avg: 42, p90: 42 });
  });

  it('2 个样本：p90 取第 2 个（ceil(1.8)=2）', () => {
    expect(summarizeSamples([10, 20]).p90).toBe(20);
  });

  it('20 个样本：P90 是第 18 个', () => {
    const values = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(summarizeSamples(values).p90).toBe(18);
  });

  it('NULL 不参与计算', () => {
    expect(summarizeSamples([null, 10, null, 20]).p90).toBe(20);
    expect(summarizeSamples([null, 10, null, 20]).avg).toBe(15);
  });

  it('全是 NULL / 空数组 → 两个都是 null（不是 0）', () => {
    expect(summarizeSamples([null, null])).toEqual({ avg: null, p90: null });
    expect(summarizeSamples([])).toEqual({ avg: null, p90: null });
  });

  it('乱序输入也能算出正确的 P90（内部排序）', () => {
    // [9,1,5,10,3] 排序后是 [1,3,5,9,10]，第 ceil(4.5)=5 个是 10
    expect(summarizeSamples([9, 1, 5, 10, 3]).p90).toBe(10);
  });

  it('平均值保留一位小数', () => {
    expect(summarizeSamples([1, 2]).avg).toBe(1.5);
    expect(summarizeSamples([1, 2, 3]).avg).toBe(2);
  });
});

describe('summarizeOps：按 kind 聚合', () => {
  const row = (kind: TaskOpRow['kind'], cpu: number | null, mem: number | null, wall: number | null) => ({
    kind, cpu_ms: cpu, mem_peak_bytes: mem, wall_ms: wall,
  }) as never;

  it('五个 kind 都输出（没样本的 count=0、值为 null）', () => {
    const stats = summarizeOps([]);
    expect(stats.map((s) => s.kind)).toEqual([...OP_KINDS]);
    for (const s of stats) {
      expect(s.count).toBe(0);
      expect(s.cpuMs).toEqual({ avg: null, p90: null });
    }
  });

  it('按 kind 分开统计，互不影响', () => {
    const stats = summarizeOps([
      row('verify_browser', 1000, 100_000_000, 5000),
      row('verify_browser', 3000, 200_000_000, 7000),
      row('render_video', 500_000, 1_000_000_000, 120_000),
    ]);
    const browser = stats.find((s) => s.kind === 'verify_browser')!;
    const render = stats.find((s) => s.kind === 'render_video')!;
    expect(browser.count).toBe(2);
    expect(browser.cpuMs.avg).toBe(2000);
    expect(browser.cpuMs.p90).toBe(3000);
    expect(render.count).toBe(1);
    expect(render.cpuMs.p90).toBe(500_000);
    // 没出现的 kind 仍然是 0
    expect(stats.find((s) => s.kind === 'exec_heavy')!.count).toBe(0);
  });

  it('count 含 NULL 样本，*Samples 只数有值的', () => {
    const [browser] = summarizeOps([
      row('verify_browser', null, 100, 5000),
      row('verify_browser', 2000, null, 6000),
    ]);
    expect(browser!.count).toBe(2);
    expect(browser!.cpuSamples).toBe(1);
    expect(browser!.memSamples).toBe(1);
    expect(browser!.wallSamples).toBe(2);
    expect(browser!.cpuMs.p90).toBe(2000);
  });

  it('整组 cpu 都读不到 → cpuMs 是 null 而 count 仍记次数', () => {
    const stats = summarizeOps([row('verify_video', null, null, 8000)]);
    const video = stats.find((s) => s.kind === 'verify_video')!;
    expect(video.count).toBe(1);
    expect(video.cpuMs).toEqual({ avg: null, p90: null });
    expect(video.wallMs.p90).toBe(8000);
  });
});

describe('令牌排队时间与降级（迁移 008）', () => {
  const rowWithToken = (
    kind: TaskOpRow['kind'],
    tokenWait: number | null,
    degraded: number | string,
  ) => ({ kind, cpu_ms: null, mem_peak_bytes: null, wall_ms: 1000, token_wait_ms: tokenWait, token_degraded: degraded }) as never;

  it('tokenWaitMs 用 avg / P90；NULL（开关关闭 / 不占令牌）不计入但计入 count', () => {
    const stats = summarizeOps([
      rowWithToken('verify_browser', 100, 0),
      rowWithToken('verify_browser', null, 0), // 开关关闭的那一次
      rowWithToken('verify_browser', 300, 0),
    ]);
    const browser = stats.find((s) => s.kind === 'verify_browser')!;
    expect(browser.count).toBe(3);
    expect(browser.tokenWaitSamples).toBe(2); // 只有两条有值
    expect(browser.tokenWaitMs.avg).toBe(200);
    expect(browser.tokenWaitMs.p90).toBe(300);
  });

  it('0 是有效样本（立刻就拿到），会把平均拉低', () => {
    const stats = summarizeOps([rowWithToken('render_video', 0, 0), rowWithToken('render_video', 100, 0)]);
    const render = stats.find((s) => s.kind === 'render_video')!;
    expect(render.tokenWaitSamples).toBe(2);
    expect(render.tokenWaitMs.avg).toBe(50);
    expect(render.tokenWaitMs.p90).toBe(100);
  });

  it('整组都没有排队样本（开关关闭）→ avg / p90 是 null，不是 0', () => {
    const stats = summarizeOps([rowWithToken('verify_document', null, 0)]);
    const doc = stats.find((s) => s.kind === 'verify_document')!;
    expect(doc.tokenWaitSamples).toBe(0);
    expect(doc.tokenWaitMs).toEqual({ avg: null, p90: null });
  });

  it('tokenDegraded 是次数（该 kind 里 =1 的条数），不是 avg/p90', () => {
    const stats = summarizeOps([
      rowWithToken('render_video', 500, 1),
      rowWithToken('render_video', 0, 0),
      rowWithToken('render_video', 700, '1'), // 驱动可能把 TINYINT 给成字符串
      rowWithToken('verify_browser', 0, 0),
    ]);
    const render = stats.find((s) => s.kind === 'render_video')!;
    expect(render.tokenDegraded).toBe(2);
    expect(stats.find((s) => s.kind === 'verify_browser')!.tokenDegraded).toBe(0);
  });

  it('没有样本的 kind → 两项都是空值（降级次数 0、排队 avg/p90 null）', () => {
    const stats = summarizeOps([]);
    for (const s of stats) {
      expect(s.tokenWaitSamples).toBe(0);
      expect(s.tokenWaitMs).toEqual({ avg: null, p90: null });
      expect(s.tokenDegraded).toBe(0);
    }
  });
});

describe('toTaskOp：DB 行 → 对外形状', () => {
  const base = {
    id: 7,
    task_id: 't',
    kind: 'verify_browser' as const,
    cpu_ms: 3000,
    mem_peak_bytes: 2048,
    wall_ms: 9000,
    ok: 1,
    detail: null,
    created_at: new Date('2026-12-05T00:00:00Z'),
    token_wait_ms: 120,
    token_degraded: 1,
  } as TaskOpRow;

  it('字段映射正确，ok 变布尔', () => {
    expect(toTaskOp(base)).toMatchObject({
      id: 7,
      kind: 'verify_browser',
      cpuMs: 3000,
      memPeakBytes: 2048,
      wallMs: 9000,
      ok: true,
      detail: null,
      createdAt: '2026-12-05T00:00:00.000Z',
    });
  });

  it('令牌两项也映射：token_wait_ms → tokenWaitMs（null 保持 null），token_degraded → 布尔', () => {
    expect(toTaskOp(base)).toMatchObject({ tokenWaitMs: 120, tokenDegraded: true });
    // 开关关闭 / 该 kind 不占令牌：DB 是 NULL，对外也必须是 null（不是 0）
    expect(toTaskOp({ ...base, token_wait_ms: null, token_degraded: 0 })).toMatchObject({
      tokenWaitMs: null,
      tokenDegraded: false,
    });
    // 0 是有效值（立刻就拿到），不能被当成 null
    expect(toTaskOp({ ...base, token_wait_ms: 0 })).toMatchObject({ tokenWaitMs: 0 });
  });

  it('ok=0 → false；NULL 数值保持 null', () => {
    expect(toTaskOp({ ...base, ok: 0, cpu_ms: null, mem_peak_bytes: null, wall_ms: null })).toMatchObject({
      ok: false,
      cpuMs: null,
      memPeakBytes: null,
      wallMs: null,
    });
  });

  it('BIGINT 以字符串返回时也能转成数字', () => {
    expect(toTaskOp({ ...base, mem_peak_bytes: '1073741824' }).memPeakBytes).toBe(1_073_741_824);
  });
});
