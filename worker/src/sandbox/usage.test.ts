// 沙箱实测占用的解析与按环节记账（issue #110 第 2 步）的单测。
//
// 覆盖 issue 与补充评论要求的要点：
//   1. 三个采样点 → agent 段 / 验收段分别算（不是总时长）
//   2. cgroup v2 与 v1 两种格式都能解析
//   3. **读不到记 null，不能当成 0**（0 与 null 含义不同）
//   4. 计数变小（回绕 / 沙箱重建）按读不到处理
//   5. 没跑验收时验收段记 0（「没跑」是已知事实，不是读不到）
import { describe, expect, it } from 'vitest';
import { CGROUP_READ_COMMAND, buildSandboxUsage, cpuMsBetween, parseCgroupSample } from './usage.js';

describe('parseCgroupSample：cgroup v2 / v1 都能读', () => {
  it('v2：usage_usec（微秒）+ memory.peak', () => {
    const sample = parseCgroupSample('usage_usec 1234567\nmemory_peak 402653184\n');
    expect(sample.cpuUseMicros).toBe(1234567);
    expect(sample.memPeakBytes).toBe(402653184);
  });

  it('v1：cpuacct.usage 是纳秒 → 换算成微秒', () => {
    const sample = parseCgroupSample('usage_nsec 1234567000\nmemory_peak 268435456\n');
    expect(sample.cpuUseMicros).toBe(1234567);
    expect(sample.memPeakBytes).toBe(268435456);
  });

  it('空输出 / 多余行 / 非法值 → null（不是 0）', () => {
    expect(parseCgroupSample('')).toEqual({ cpuUseMicros: null, memPeakBytes: null });
    expect(parseCgroupSample('SomeRandom\n\n')).toEqual({ cpuUseMicros: null, memPeakBytes: null });
    expect(parseCgroupSample('usage_usec not-a-number\n')).toEqual({ cpuUseMicros: null, memPeakBytes: null });
    // 负数不可能出现在这两个计数里，按读不到处理
    expect(parseCgroupSample('usage_usec -5\n')).toEqual({ cpuUseMicros: null, memPeakBytes: null });
  });

  it('只读到其中一个：另一个仍是 null', () => {
    expect(parseCgroupSample('usage_usec 100\n')).toEqual({ cpuUseMicros: 100, memPeakBytes: null });
    expect(parseCgroupSample('memory_peak 4096\n')).toEqual({ cpuUseMicros: null, memPeakBytes: 4096 });
  });

  it('读取命令同时覆盖 v2 与 v1，且不会因文件缺失而失败', () => {
    // 命令里必须带 || 兜底（`if [ -r ... ]`），否则 exec 非零退出会被当成故障
    expect(CGROUP_READ_COMMAND).toContain('/sys/fs/cgroup/cpu.stat');
    expect(CGROUP_READ_COMMAND).toContain('usage_usec');
    expect(CGROUP_READ_COMMAND).toContain('/sys/fs/cgroup/cpuacct/cpuacct.usage');
    expect(CGROUP_READ_COMMAND).toContain('/sys/fs/cgroup/memory.peak');
    expect(CGROUP_READ_COMMAND).toContain('memory.max_usage_in_bytes');
    // 每个分支都是 `if [ -r ... ]`：读不到就不输出，命令整体仍以 0 退出
    const branches = CGROUP_READ_COMMAND.split(';').filter((part) => part.includes('/sys/fs/cgroup/'));
    expect(branches.length).toBeGreaterThanOrEqual(4);
    expect(CGROUP_READ_COMMAND).not.toMatch(/\|\|\s*false/);
  });
});

describe('cpuMsBetween：两段都用同一个口径', () => {
  it('正常做差：微秒 → 毫秒', () => {
    expect(cpuMsBetween(1_000_000, 2_500_000)).toBe(1500);
  });

  it('任一端为 null → null（不是 0）', () => {
    expect(cpuMsBetween(null, 100)).toBeNull();
    expect(cpuMsBetween(100, null)).toBeNull();
    expect(cpuMsBetween(null, null)).toBeNull();
  });

  it('后一次比前一次小（回绕 / 沙箱重建）→ null', () => {
    expect(cpuMsBetween(5000, 100)).toBeNull();
  });

  it('相等 → 0（读到了但没消耗）', () => {
    expect(cpuMsBetween(42, 42)).toBe(0);
  });
});

describe('buildSandboxUsage：按环节记录（补充评论的要求）', () => {
  it('agent 段与验收段分开算，不是总时长', () => {
    const record = buildSandboxUsage({
      start: { cpuUseMicros: 1_000_000, memPeakBytes: null },
      verifyStart: { cpuUseMicros: 4_000_000, memPeakBytes: null },
      end: { cpuUseMicros: 7_500_000, memPeakBytes: 536_870_912 },
      wallMs: 305_000,
    });
    // agent 阶段 = 4000s - 1000s = 3 秒；验收阶段 = 7.5 - 4 = 3.5 秒
    expect(record.agentCpuMs).toBe(3000);
    expect(record.verifyCpuMs).toBe(3500);
    expect(record.memPeakBytes).toBe(536_870_912);
    expect(record.wallMs).toBe(305_000);
  });

  it('没跑验收（verifyStart 为 null）：验收段记 0，agent 段仍从开始算到结束', () => {
    const record = buildSandboxUsage({
      start: { cpuUseMicros: 1_000_000, memPeakBytes: null },
      verifyStart: null,
      end: { cpuUseMicros: 2_000_000, memPeakBytes: 1024 },
      wallMs: 30_000,
    });
    expect(record.agentCpuMs).toBe(1000);
    expect(record.verifyCpuMs).toBe(0);
    expect(record.memPeakBytes).toBe(1024);
  });

  it('cgroup 完全读不到 → 四项都是 null（不是 0）', () => {
    const record = buildSandboxUsage({ start: null, verifyStart: null, end: null, wallMs: 1200 });
    expect(record.agentCpuMs).toBeNull();
    expect(record.verifyCpuMs).toBeNull();
    expect(record.memPeakBytes).toBeNull();
    // wall time 不依赖 cgroup，照常记
    expect(record.wallMs).toBe(1200);
  });

  it('只读到内存峰值也能落库（CPU 为 null）', () => {
    const record = buildSandboxUsage({
      start: { cpuUseMicros: null, memPeakBytes: null },
      verifyStart: { cpuUseMicros: null, memPeakBytes: null },
      end: { cpuUseMicros: null, memPeakBytes: 268_435_456 },
      wallMs: 60_000,
    });
    expect(record.agentCpuMs).toBeNull();
    expect(record.verifyCpuMs).toBeNull();
    expect(record.memPeakBytes).toBe(268_435_456);
  });

  it('wall time 非法值（NaN / 负数）记 null', () => {
    expect(buildSandboxUsage({ start: null, verifyStart: null, end: null, wallMs: Number.NaN }).wallMs).toBeNull();
    expect(buildSandboxUsage({ start: null, verifyStart: null, end: null, wallMs: -1 }).wallMs).toBeNull();
  });
});
