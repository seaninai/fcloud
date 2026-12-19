// 子进程组的启动与中止（2026-12）。
//
// 为什么需要它：kubectl exec 断开**不会杀掉远端进程**。重活（转 PDF / 截图 / 渲染）在
// 沙箱里跑的时候，如果令牌被回收而我们只是「不再等它」，进程会继续吃内存，而额度已经被别人拿走 ——
// 同一份内存被用两次。
//
// 做法：
//   1. 启动重活命令时用 setsid 建新的进程组，把进程组号写进 /tmp/heavy-<opId>.pgid；
//   2. 中止时 exec 一次 `kill -TERM -<pgid>`，等 5 秒，还在就 `kill -KILL -<pgid>`。
//
// 安全：pgid 必须是正整数，而且**不能是 0 / 1 / 自己的进程组**（负数传给 kill 时会变成
// 「杀掉整个进程组」，写错就是杀光沙箱）。所有命令串都是常量，只有数字经校验后拼进去。
import type { Sandbox } from '@fcloud/shared';

/** 进程组号写在哪（相对沙箱根）。 */
export const PGID_DIR = '/tmp';
/** TERM 之后等多久再 KILL。 */
export const KILL_ESCALATE_MS = 5_000;

/** 写 pgid 文件的路径。opId 只允许安全字符（防路径穿越）。 */
export function pgidPath(opId: string): string {
  const safe = opId.replace(/[^A-Za-z0-9_-]/g, '_');
  return `${PGID_DIR}/heavy-${safe}.pgid`;
}

/**
 * 把一个要跑的命令包成「新进程组 + 记录 pgid」的形式。
 *
 * 结构（注意只有**一层**单引号，`quoted` 里的 `'\''` 转义正好在这种上下文里有效）：
 *   setsid sh -c 'echo $$ > /tmp/heavy-<id>.pgid; <原命令>' &
 *   bg=$!; [ -f 文件 ] || echo $bg > 文件; wait $bg
 *
 * **为什么 pgid 要在 setsid 子进程内部写**（原先的 `echo $!` 是 bug）：
 * `setsid` 在调用方已经是进程组组长时**会再 fork 一次**（util-linux setsid(1)），
 * 外层拿到 `$!` 是 setsid 自己的 pid，而真正跑命令的是它 fork 出来的子进程；
 * setsid 写完就退，那个 pid 随即变成僵尸 / 被回收 —— 记下来的 pgid 杀不到任何东西。
 * 子 shell 里 `$$` 是**它自己**的 pid，而它正是新会话 / 新进程组的组长，这才准。
 *
 * 兜底：子 shell 还没来得及写文件时用外层 `$!` 补一次（对「setsid 没二次 fork」的
 * 情况两条路径指向同一个 pid）。
 *
 * **为什么不能在原命令前加 `exec`**（3.26.0 线上事故）：
 * 重活命令大多是复合命令（例如 `cd /workspace/video && npx remotion render ...`），
 * `exec` 不能接 shell 内建命令 `cd` 或 `&&`，会直接 `exit 127`（cd: not found）。
 * 不加 `exec` 时，子 shell 是新进程组组长（pgid = $$），所有子孙进程都在同一进程组里，
 * `kill -TERM -<pgid>` / `kill -KILL -<pgid>`（负号）会杀掉整个进程组，不会漏网。
 */
export function wrapWithProcessGroup(command: string, opId: string): string {
  const path = pgidPath(opId);
  // 单引号包住原命令：里面的单引号按 shell 规则转义
  const quoted = command.replace(/'/g, `'\\''`);
  return (
    `setsid sh -c 'echo $$ > ${path}; ${quoted}' & ` +
    `bg=$!; [ -f ${path} ] || echo $bg > ${path}; wait $bg`
  );
}

/**
 * 从沙箱读 pgid。读不到 / 内容非法 → null（调用方跳过 kill，不误杀）。
 *
 * 合法性：必须是正整数，且不能是 1（init）——kill -1 会把信号发给所有进程。
 */
export function parsePgid(raw: string): number | null {
  const text = raw.trim().split('\n')[0] ?? '';
  if (!/^\d{1,10}$/.test(text)) return null;
  const pid = Number(text);
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  return pid;
}

/**
 * 中止一个重活的进程组：TERM → 等 5 秒 → 还在就 KILL → 删掉 pgid 文件。
 *
 * **绝不抛**：中止是清理动作，它失败不能让整条任务失败（令牌本来就已经没了）。
 * 返回是否真的发了信号（给日志 / 测试断言用）。
 *
 * 结束（KILL 完 / 早就不在了）都要把 `/tmp/heavy-<opId>.pgid` 删掉：
 * 沙箱是复用的，留着文件会让下一次同名 opId 的 kill 误杀**新进程组**。
 */
export async function killHeavyProcessGroup(
  sandbox: Pick<Sandbox, 'exec' | 'readFile'>,
  opId: string,
  opts: { escalateMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ signalled: boolean; escalated: boolean; pgid: number | null }> {
  const path = pgidPath(opId);
  let pgid: number | null = null;
  try {
    const bytes = await sandbox.readFile(path);
    pgid = parsePgid(new TextDecoder().decode(bytes));
  } catch {
    // 没有 pgid 文件（命令还没走到 setsid / 不是重活）→ 没什么可杀的
  }
  if (pgid === null) return { signalled: false, escalated: false, pgid: null };

  /** 删掉 pgid 文件（失败无所谓：沙箱可能已经没了）。 */
  const cleanup = async (): Promise<void> => {
    try {
      await sandbox.exec(`rm -f ${path}`);
    } catch {
      /* 清理失败不影响中止结果 */
    }
  };

  const run = async (signal: 'TERM' | 'KILL'): Promise<boolean> => {
    try {
      // 命令串是常量 + 校验过的整数：外部输入没有拼进命令的机会
      const res = await sandbox.exec(`kill -${signal} -${pgid}`);
      // kill 返回非 0 通常意味着「进程已经没了」，不是错误
      return res.exitCode === 0;
    } catch {
      return false;
    }
  };

  const term = await run('TERM');
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // 还没退出就升级到 KILL（ESRCH / 权限错误都会让上面的 exec 失败，此时直接算已退出）
  if (!term) {
    await cleanup();
    return { signalled: false, escalated: false, pgid };
  }

  await sleep(opts.escalateMs ?? KILL_ESCALATE_MS);
  // 用 kill -0 探测进程组还在不在：返回 0 = 还在
  let alive = false;
  try {
    const probe = await sandbox.exec(`kill -0 -${pgid}`);
    alive = probe.exitCode === 0;
  } catch {
    alive = false;
  }
  if (!alive) {
    await cleanup();
    return { signalled: true, escalated: false, pgid };
  }

  const kill = await run('KILL');
  await cleanup();
  return { signalled: true, escalated: kill, pgid };
}
