// 为 `review_diff` 准备一个只读基线仓库（issue #32 的落地点）。
//
// ## 为什么需要这个
//
// FinalCheck 的 `review_diff` 默认在**一个已有 git 历史的仓库**里跑 `git diff HEAD`。
// 但 fcloud 的沙箱 `/workspace` 是个空目录：agent 从零写文件，**没有 git 仓库**
// （`worker/src` 里没有 init / add / commit 的任何调用）。直接移植会得到一个永远
// 报「不是 git 仓库」的工具 —— issue 验收第 3 条（真实任务里模型调它）也就无从谈起。
//
// ## 做法
//
// 在 `/tmp` 下（**不在 `/workspace` 里**，避免被 `uploadSourceArchive` 打进 src 归档、
// 也避免污染用户看到的工作区）建一个临时仓库，然后用
//
//     git --git-dir=<tmp>/.git --work-tree=/workspace diff <base>
//
// 把工作区当工作树。基线提交在**任务开始、agent 动手之前**做一次，内容是当时的工作区；
// 之后 agent 写的每一个改动，`review_diff` 都能看到。
//
// ## 安全边界（与 review_diff 本身一致）
//
// - 唯一的写操作是 `git init` 与 `git add`/`commit` **到那个临时仓库**，发生在沙箱内、
//   只影响基线快照；从不碰用户的 git 历史（本来也没有）。
// - `git status --porcelain` / `git diff` 仍是只读的。
// - 整个过程失败都**不影响任务**：没有基线时 review_diff 会返回「不是 git 仓库」，
//   与接入前一致（工具照常可用，只是看不到改动）。
import { shellQuote } from '../sandbox/paths.js';

/** 基线仓库的 git 目录（在 /tmp，不进 /workspace）。 */
export const REVIEW_BASELINE_GIT_DIR = '/tmp/.fcloud-review.git';

/** 只读环境变量：不分页、不交互、不刷 index 锁。 */
const GIT_ENV = 'GIT_PAGER=cat GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0';

/** 提交基线时用的身份（沙箱里没有全局 git 配置）。 */
const IDENT = '-c user.name=fcloud -c user.email=fcloud@localhost';

/**
 * 把 `/workspace` 当成工作树、临时仓库当 git 目录，拼出 git 命令前缀。
 *
 * `--work-tree` 用绝对路径：命令可能以任意 cwd 执行，不能依赖 cwd。
 */
export function baselineGitPrefix(workTree: string): string {
  return `${GIT_ENV} git ${IDENT} --git-dir=${shellQuote(REVIEW_BASELINE_GIT_DIR)} --work-tree=${shellQuote(workTree)}`;
}

/**
 * 建立基线快照（幂等）。
 *
 * 步骤（全部在该临时仓库里）：
 *   1. `git init <tmp>`（已存在则跳过，`init` 幂等）
 *   2. 把工作区全部加进来（`.fcloud/` 这类内部目录排除，与 src 归档口径一致）
 *   3. commit —— 用 `--allow-empty`：空工作区也要有一个基线条，否则 diff 无从比较
 *
 * 任一步失败就返回 `{ ok: false, reason }`；调用方**只记日志**，绝不让任务失败。
 */
export async function prepareReviewBaseline(
  sandbox: { exec(cmd: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string }> },
  opts: { workTree: string; timeoutMs?: number },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  try {
    // init 只要建在 /tmp 那个 git dir 上（`--work-tree` 之后由每条命令带上）。
    const init = await sandbox.exec(
      `git ${IDENT} --git-dir=${shellQuote(REVIEW_BASELINE_GIT_DIR)} init --quiet`,
      { timeoutMs },
    );
    if (init.exitCode !== 0) return { ok: false, reason: `git init 失败：${init.stderr.slice(0, 200)}` };

    // 加全部 + 提交。排除内部目录：agent 不该在 diff 里看到 .fcloud 的笔记。
    // `-A` 会把删除也算进来；基线阶段工作区是干净的，等价于「全部新增」。
    const add = await sandbox.exec(
      `${baselineGitPrefix(opts.workTree)} add -A -- . ':!.fcloud'`,
      { cwd: opts.workTree, timeoutMs },
    );
    if (add.exitCode !== 0) return { ok: false, reason: `git add 失败：${add.stderr.slice(0, 200)}` };

    const commit = await sandbox.exec(
      `${baselineGitPrefix(opts.workTree)} commit --quiet --allow-empty --no-verify -m 'fcloud review baseline'`,
      { cwd: opts.workTree, timeoutMs },
    );
    if (commit.exitCode !== 0) return { ok: false, reason: `git commit 失败：${commit.stderr.slice(0, 200)}` };

    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e as Error).message.slice(0, 200) };
  }
}

/**
 * 只读审查前的「登记新文件」步骤（**不写工作区、不提交**）。
 *
 * ## 为什么需要
 *
 * agent 从空目录新建的文件在 git 眼里是 **untracked**，而 `git diff HEAD` **不包含** untracked
 * 文件 —— 实测：基线后写了 `dist/app.js`，`git status` 能看到 `?? dist/app.js`，
 * 但 `git diff HEAD` 与 `git diff HEAD --name-status` 都返回空。
 * 那样 `review_diff` 就永远报「没有改动」，这个工具也就失去意义。
 *
 * ## 做法
 *
 * `git add --intent-to-add -A`：只把路径登记进 index（内容不写入对象库），
 * 之后 `git diff HEAD` 就能看到它们，且**没有任何提交、不改变工作区文件**。
 * 这是 `git diff` 的官方用法（等价于「预览一个还没 add 的新文件」）。
 *
 * ## 边界
 *
 * - 写的是 `/tmp` 那个临时仓库的 index，**不碰用户的 git 历史**（本来也没有）。
 * - 失败返回 `{ ok:false }`，`review_diff` 退化成「看不到新增文件」（老行为），不抛异常。
 */
export async function stageNewFilesForReview(
  sandbox: { exec(cmd: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string }> },
  opts: { workTree: string; timeoutMs?: number },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  try {
    const res = await sandbox.exec(
      `${baselineGitPrefix(opts.workTree)} add --intent-to-add -A -- . ':!.fcloud'`,
      { cwd: opts.workTree, timeoutMs },
    );
    if (res.exitCode !== 0) return { ok: false, reason: `git add -N 失败：${res.stderr.slice(0, 200)}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e as Error).message.slice(0, 200) };
  }
}

/**
 * 基线是否可用（只跑一次 `rev-parse`，便宜）。
 *
 * 用它来决定 `review_diff` 的默认 base：有基线时 `HEAD` 有意义；
 * 没有基线时（驱动的沙箱不允许 git / init 失败），工具会给出「不是 git 仓库」。
 */
export async function hasReviewBaseline(
  sandbox: { exec(cmd: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string }> },
): Promise<boolean> {
  try {
    const res = await sandbox.exec(
      `git --git-dir=${shellQuote(REVIEW_BASELINE_GIT_DIR)} rev-parse --verify HEAD`,
      { timeoutMs: 15_000 },
    );
    return res.exitCode === 0;
  } catch {
    return false;
  }
}
