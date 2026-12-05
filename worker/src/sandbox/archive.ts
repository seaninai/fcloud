// 归档解压的共用逻辑（docker / k8s 两个驱动都用它）。
//
// 为什么需要这一层（issue #32 / PR #35 复审）：
// 沙箱以非 root 跑（docker 用的 `--user node`，k8s 用 runAsUser），并且 docker 侧是 `--cap-drop=ALL`；
// tar 默认会尝试还原归档里的**属主 / 权限 / 时间戳**，而 Linux 只允许文件属主或 CAP_FOWNER 改这些。
// 只要目标目录 / 归档里的 `.` 归 root（我们的沙箱正是这样），解压就报
//   tar: .: Cannot utime: Operation not permitted
//   tar: .: Cannot change mode to rwxr-xr-x: Operation not permitted
// 并 exit 2，整条任务被判失败 / 走 retry —— 线上用户已经踩到（同会话第二轮）。
//
// 防线有两层：
//   1) 解压加 `-m --no-same-owner --no-same-permissions`：不去动这些元数据；
//   2) **线上已经存下的旧归档里还带着 `.`**（打包侧修好之前生成的），只靠参数仍会在
//      `.` 的 chmod 上失败。所以再兜一层：只剩元数据告警时不算失败（文件内容已经解出来了），
//      但必须打一行 warn 留痕，避免以后真出权限问题看不到。

/** 解压时统一加的参数：不动 mtime / 不 chown / 不按归档改权限。 */
export const TAR_EXTRACT_FLAGS = '-m --no-same-owner --no-same-permissions';

/** 解压到 dir 的 tar 命令（不含 mkdir；调用方自己补，因为两个驱动的 stdin 喂法不同）。 */
export function tarExtractCommand(dirQuoted: string): string {
  return `tar xzf - -C ${dirQuoted} ${TAR_EXTRACT_FLAGS}`;
}

/** 只有元数据类告警（不涉及真正的读写/创建失败）时为 true。 */
export function onlyMetadataWarnings(stderr: string): boolean {
  return (
    /Cannot utime|Cannot change mode|Cannot change ownership|Cannot chmod/i.test(stderr) &&
    !/Cannot (open|write|mkdir|create|symlink|link)/i.test(stderr)
  );
}

/**
 * 把一次解压的退出码 + stderr 判定成败。
 * - exit 0 → 成功
 * - 只有元数据告警 → 视为成功，但打 warn（带 stderr 前 200 字，老归档会走到这里）
 * - 其它 → 抛错
 */
export function assertArchiveExtracted(opts: { dir: string; exitCode: number; stderr: string }): void {
  if (opts.exitCode === 0) return;
  if (onlyMetadataWarnings(opts.stderr)) {
    console.warn(
      `[worker] 解压 ${opts.dir} 时 tar 报元数据告警但内容已解出，按成功处理（旧归档可能带 .）：${opts.stderr.slice(0, 200)}`,
    );
    return;
  }
  throw new Error(`解压归档到沙箱失败（${opts.dir}）：${opts.stderr.slice(0, 500)}`);
}
