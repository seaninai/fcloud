// 沙箱实测占用的读取与按环节记账（issue #110 第 2 步）。
//
// 三个采样点（issue 的补充评论要求的「按环节记录」）：
//   t0  沙箱建好、agent 开始前
//   t1  agent 跑完、进入验收前（= 开始验收前）
//   t2  任务结束、销毁沙箱前
// 于是：
//   agent 阶段 CPU = t1 - t0（写代码、等模型回复）
//   验收阶段 CPU   = t2 - t1（截图 / 转 PDF / 渲染，含验收不过后的修复轮）
//   内存峰值       = t2 读到的 memory.peak（cgroup 的累计峰值，不必自己求 max）
//   wall time      = 任务开始到写终态
//
// **读不到就记 null，绝不能让任务失败**：cgroup v1 老内核没有 memory.peak、
// 权限不对、沙箱已经崩了都算「读不到」。null 与 0 含义不同（0 = 读到了但没消耗）。
//
// 这些函数都是纯的（除 readSandboxUsage 走一次 exec），方便单测。

/** 一次 cgroup 采样：CPU 累计微秒 + 内存峰值字节（任一读不到为 null）。 */
export interface SandboxSample {
  cpuUseMicros: number | null;
  memPeakBytes: number | null;
}

/** 一次任务结束时要落库的四项（都能为 null）。 */
export interface SandboxUsageRecord {
  /** agent 阶段的 CPU 毫秒（t1-t0） */
  agentCpuMs: number | null;
  /** 验收阶段的 CPU 毫秒（t2-t1；没跑验收 = 0） */
  verifyCpuMs: number | null;
  /** cgroup 的 memory.peak（t2） */
  memPeakBytes: number | null;
  /** 任务 wall time 毫秒 */
  wallMs: number | null;
}

/**
 * 读取沙箱 cgroup 的命令。
 *
 * 只读两个文件、输出两行 `键=值`，由 parseCgroupSample 解析：
 *   /sys/fs/cgroup/cpu.stat 的 `usage_usec`（cgroup v2；v1 在 cpuacct.usage 里，单位纳秒）
 *   /sys/fs/cgroup/memory.peak（v2 专有；v1 是 memory.max_usage_in_bytes）
 * 两条都加 `|| true`：读不到不该让 exec 非零退出（调用方只看 stdout）。
 * 不做 `cat` 整文件——cpu.stat 有十来行，只取需要的那行，省得在解析上出错。
 */
export const CGROUP_READ_COMMAND = [
  // cgroup v2：/sys/fs/cgroup/cpu.stat 里有 `usage_usec 123`
  'if [ -r /sys/fs/cgroup/cpu.stat ]; then while read -r k v; do [ "$k" = usage_usec ] && printf "usage_usec %s\\n" "$v" && break; done < /sys/fs/cgroup/cpu.stat; fi',
  // cgroup v1：cpuacct.usage 单位是纳秒
  'if [ -r /sys/fs/cgroup/cpuacct/cpuacct.usage ]; then printf "usage_nsec %s\\n" "$(cat /sys/fs/cgroup/cpuacct/cpuacct.usage)"; fi',
  'if [ -r /sys/fs/cgroup/memory.peak ]; then printf "memory_peak %s\\n" "$(cat /sys/fs/cgroup/memory.peak)"; fi',
  'if [ -r /sys/fs/cgroup/memory/memory.max_usage_in_bytes ]; then printf "memory_peak %s\\n" "$(cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes)"; fi',
].join('; ');

/**
 * 解析 CGROUP_READ_COMMAND 的输出（也容忍任何多余行：只认认得的键）。
 *
 * 为什么不用 `/sys/fs/cgroup/...cpu.stat` 直接 cat 后整体解析：`sh` 与 busybox 都能跑
 * 上面那条命令；这里只做纯字符串处理，单测直接喂文本。
 */
export function parseCgroupSample(stdout: string): SandboxSample {
  let cpuUseMicros: number | null = null;
  let memPeakBytes: number | null = null;
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const [key, ...rest] = trimmed.split(/\s+/);
    const value = Number(rest.join(' '));
    if (!Number.isFinite(value) || value < 0) continue;
    if (key === 'usage_usec') cpuUseMicros = Math.round(value);
    // cgroup v1 的 cpuacct.usage 是纳秒
    else if (key === 'usage_nsec') cpuUseMicros = Math.round(value / 1000);
    else if (key === 'memory_peak') memPeakBytes = Math.round(value);
  }
  return { cpuUseMicros, memPeakBytes };
}

/**
 * 由两次采样求「这一阶段的 CPU 毫秒」。
 *
 * 返回 null 的情况（都表示「读不到」，而不是 0）：
 *   - 任一端没采到（cpu 为 null）
 *   - 计数回绕 / 沙箱重建导致后一次比前一次小（负数不合理，按读不到处理）
 * 两段都用同一个函数算，保证口径一致（agent 段 t1-t0、验收段 t2-t1）。
 */
export function cpuMsBetween(start: number | null, end: number | null): number | null {
  if (start === null || end === null) return null;
  const micros = end - start;
  if (!Number.isFinite(micros) || micros < 0) return null;
  return Math.round(micros / 1000);
}

/**
 * 合成要落库的四个值。
 *
 * - `verifyStart` 为 null（例如 agent 阶段就失败、根本没进验收）：验收段记 0 而不是 null
 *   ——「没跑验收」是已知事实，不是读不到。
 * - 任务在 agent 阶段失败：`agentCpuMs` 仍然要记（那是最需要看的数据）。
 */
export function buildSandboxUsage(input: {
  start: SandboxSample | null;
  verifyStart: SandboxSample | null;
  end: SandboxSample | null;
  /** 任务开始执行到写终态（毫秒） */
  wallMs: number | null;
}): SandboxUsageRecord {
  const { start, verifyStart, end, wallMs } = input;
  const agentCpuMs = cpuMsBetween(start?.cpuUseMicros ?? null, (verifyStart ?? end)?.cpuUseMicros ?? null);
  // 验收段：真跑过验收就做差；没跑过（verifyStart 为 null）要区分两种情况 ——
  //   - 结束时的采样读到了（end !== null）：能确认「没进验收就结束了」，记 0
  //   - 结束时也读不到（end === null）：**不能**记 0，那等于声称「验收没消耗 CPU」，
  //     而实际上是不知道。按「读不到」记 null（issue 要求读不到就 null）。
  const verifyCpuMs = verifyStart !== null
    ? cpuMsBetween(verifyStart.cpuUseMicros, end?.cpuUseMicros ?? null)
    : end !== null
      ? 0
      : null;
  return {
    agentCpuMs,
    verifyCpuMs,
    memPeakBytes: end?.memPeakBytes ?? null,
    wallMs: wallMs !== null && Number.isFinite(wallMs) && wallMs >= 0 ? Math.round(wallMs) : null,
  };
}
