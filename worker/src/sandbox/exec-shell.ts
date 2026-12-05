// exec 命令的 shell 包装（issue #138）。
//
// 问题：`python3 - <<'EOF' ... | tail` 这种命令，python3 不存在，但退出码取的是管道**最后一段**
// （`tail` 的 0），于是工具报 exit 0，模型以为自己成功了 —— 它会继续基于这个「成功」往下走。
//
// 解法：对**含管道**的命令改用 `bash -o pipefail`，让管道里任一段失败都体现在退出码上。
// 为什么选 pipefail 而不是「检测 stderr 里的 command not found」：
//   - 字符串匹配只能抓到那一种失败（命令不存在），抓不到权限不足、文件缺失、脚本语法错；
//   - pipefail 是让 shell 如实报告状态，从机制上覆盖所有失败原因，不依赖措辞。
//
// **只对含管道的命令启用**，其余仍用原来的 `sh`。原因：
//   1. 没有管道的命令本来就不会有这个问题（退出码就是最后一条命令的）；
//   2. `sh`（dash）有少数与 bash 不同的行为（如 `echo -e`、某些 `local` 语义），
//      不动它们可以把「行为变化」限制在真正需要的场景；
//   3. 沙箱镜像里 bash 一定存在（node:22-bookworm / fcloud-sandbox 都带），
//      但 `sh` 仍是默认路径，保持向后兼容。
//
// 误伤验证（实测，见 PR）：`grep` 无匹配在 sh 下本来就是 exit 1，pipefail 不改变它；
// `cmd || true` 在 pipefail 下仍是 0。所以「模型习惯的写法」不会被打成失败。
import { shellQuote } from './paths.js';

/**
 * 这条命令是否需要 pipefail（即是否含**不在引号里的**管道符）。
 *
 * 简单扫描而不是完整 shell 解析：目的是「别给普通命令无谓地换 shell」，
 * 判错的方向是**漏判**（当普通命令处理），不会把正常命令判坏。
 */
export function needsPipefail(cmd: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1; // 跳过被转义的字符
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '|') return true;
  }
  return false;
}

/**
 * 把命令包成「在 cwd 下、带超时、按需 pipefail」的 shell 脚本。
 *
 * 超时用 GNU `timeout`：杀整个进程组，超时退出码 124（调用方映射成 -1，见 CONTRACTS §9）。
 *
 * @param cmd       模型给的命令
 * @param cwd       工作目录（已经过 resolveWorkspacePath）
 * @param seconds   超时秒数
 * @param envPrefix 可选：`FOO='bar'` 形式的导出前缀（k8s 驱动用它注入 env）
 */
export function buildExecScript(cmd: string, cwd: string, seconds: number, envPrefix = ''): string {
  const inner = envPrefix ? `export ${envPrefix}; ${cmd}` : cmd;
  const shell = needsPipefail(inner) ? 'bash -o pipefail' : 'sh';
  // 外层始终用 sh（只跑 `cd` + `timeout`，两条都是 POSIX 的）；真正的用户命令交给 $shell。
  return `cd ${shellQuote(cwd)} && timeout -k 2s ${seconds}s ${shell} -c ${shellQuote(inner)}`;
}
