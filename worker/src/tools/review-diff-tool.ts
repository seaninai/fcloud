// `review_diff` 工具（issue #32）：只读改动审查。
//
// 与 FinalCheck 的 `src/review-diff.mjs` 的关键差异：
//   FC 在宿主机 `spawn('git')` 读本机仓库；fcloud 的 agent 只能通过 `Sandbox.exec`
//   操作沙箱（CONTRACTS §9），所以这里把 git 命令拼成字符串喂给沙箱。
//
// 安全边界（继承 FC，逐条落实）：
//   1. **只读**：只跑 `git diff`，绝不 add / commit / checkout / push / stash。
//      命令是写死的常量 + 经 safeBase 校验的 ref，没有拼接用户可控的其它片段。
//   2. **禁外部 diff**：`--no-ext-diff --no-textconv` —— 否则仓库的 `.gitattributes`
//      或 git 配置里的 external diff 会在 worker 侧执行任意程序。
//   3. **不执行被审代码**：唯一的子进程是 git 本身。
//   4. **超时 60s**：复用沙箱 exec 的 timeout；超时返回 truncated 而不是抛异常。
//   5. **输出封顶**：8MB（与 FC 一致），超了标 truncated。
//   6. 规则只做确定性文本匹配（见 ./review-diff.ts）。
import { shellQuote, resolveWorkspacePath, WORKSPACE } from '../sandbox/paths.js';
import type { AgentTool, ToolContext, ToolResult } from './index.js';
import { analyzeUnifiedDiff, safeBase, type DiffAnalysis } from './review-diff.js';
import { baselineGitPrefix, hasReviewBaseline, stageNewFilesForReview } from './review-baseline.js';

/** 与 FC 一致：60 秒。 */
export const REVIEW_DIFF_TIMEOUT_MS = 60_000;
/** diff 文本封顶 8MB（与 FC 一致）。 */
export const REVIEW_DIFF_MAX_BYTES = 8 * 1024 * 1024;

/** 只读 git 的公共参数：关颜色、关 quotePath（中文路径不乱码）、禁外挂 diff。 */
export const REVIEW_DIFF_GIT_PREFIX = [
  '-c', 'color.ui=false',
  '-c', 'core.quotepath=false',
  'diff',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
];

/** 只读环境的 git 变量：不要分页器、不要终端交互、不要 index 刷新锁。 */
const GIT_ENV_PREFIX = 'GIT_PAGER=cat GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0';

export interface ReviewDiffResult extends DiffAnalysis {
  base: string;
  /** 出错时的一句话（如 base 不合法 / 不是 git 仓库 / 超时）。正常时为 undefined。 */
  error?: string;
  /** git 不可用或仓库不可读时的提示（与 error 二选一，给人看）。 */
  hint?: string;
}

/**
 * 把 (base) 渲染成可以安全拼进 shell 的命令串。
 *
 * 两种形态：
 *   - **基线模式**（沙箱里有 `/tmp/.fcloud-review.git`）：用 `--git-dir` + `--work-tree`
 *     把 `/workspace` 当工作树，`HEAD` 就是任务开始时的快照（见 ./review-baseline.ts）。
 *   - **普通模式**（工作区本身就是 git 仓库 / 单测）：直接在 cwd 跑 `git diff`。
 *
 * 两道闸：
 *   - `safeBase` 先做字符白名单校验（拒绝 `--global` / `$(...)` / 空格等）；
 *   - 再 `shellQuote` 一次。第二道是冗余保险：即使将来白名单放宽，单引号也能挡住。
 */
export function buildReviewDiffCommands(
  base: string,
  opts: { workTree?: string } = {},
): { nameStatus: string; diff: string } | null {
  const safe = safeBase(base);
  if (safe === null) return null;
  const quoted = shellQuote(safe);
  if (opts.workTree !== undefined) {
    // 基线模式：仓库在 /tmp，工作树是 /workspace。
    const prefix = baselineGitPrefix(opts.workTree);
    return {
      nameStatus: `${prefix} diff --no-ext-diff --no-textconv --no-color --name-status ${quoted}`,
      diff: `${prefix} diff --no-ext-diff --no-textconv --no-color ${quoted}`,
    };
  }
  const prefix = REVIEW_DIFF_GIT_PREFIX.join(' ');
  return {
    nameStatus: `${GIT_ENV_PREFIX} git ${prefix} --name-status ${quoted}`,
    diff: `${GIT_ENV_PREFIX} git ${prefix} ${quoted}`,
  };
}

/** 收拢 git 的 stderr 成一句人话（与 FC 的 gitErrorText 同口径）。 */
function gitErrorText(exitCode: number, stderr: string, cwd: string): string {
  const err = stderr.trim();
  if (err === '' && exitCode === 0) return '';
  if (/ENOENT|not found|command not found/i.test(err)) return '无法执行 git（沙箱镜像里没有或不在 PATH）';
  if (/not a git repository|不是.*git.*仓库/i.test(err)) return `不是 git 仓库（或当前目录不在仓库内）：${cwd}`;
  return `git diff 失败（exit ${exitCode}）：${err.slice(0, 300)}`;
}

/**
 * 跑一次只读审查。
 *
 * `base` 默认 HEAD（= 工作区未提交改动）。也接受 `HEAD~1` / 分支名 / sha。
 * 出错不抛：结果里带 `error`，让模型看到原因后自己决定怎么办（与 FC 的「不抛异常」一致）。
 */
export async function reviewDiff(
  ctx: Pick<ToolContext, 'sandbox'>,
  opts: { base?: unknown; cwd?: unknown } = {},
): Promise<ReviewDiffResult> {
  let cwd: string;
  try {
    // 默认在 workspace 根：仓库通常就在那里（agent 写的代码都在 /workspace 下）。
    cwd = resolveWorkspacePath(opts.cwd ?? WORKSPACE);
  } catch (e) {
    return { base: String(opts.base ?? 'HEAD'), files: [], risks: [], truncated: false, error: (e as Error).message };
  }
  const safe = safeBase(opts.base);
  if (safe === null) {
    return {
      base: String(opts.base ?? ''),
      files: [],
      risks: [],
      truncated: false,
      error: `base 不合法：${String(opts.base ?? '')}（只接受 HEAD / HEAD~1 / 分支名 / sha，不接受以 - 开头的值）`,
    };
  }

  // 沙箱里有基线仓库（/tmp/.fcloud-review.git）就把工作区当工作树用；
  // 否则退回「cwd 自己是 git 仓库」的老路径（单测 / 用户自己 init 过的目录）。
  const useBaseline = await hasReviewBaseline(ctx.sandbox);
  if (useBaseline) {
    // 关键一步：把 untracked 新文件登记成 intent-to-add，否则 `git diff HEAD` 看不见它们
    // （agent 从空目录新建的文件全是 untracked）。失败只是「看不到新增文件」，不影响任务。
    const staged = await stageNewFilesForReview(ctx.sandbox, { workTree: WORKSPACE });
    if (!staged.ok) {
      // 不 return：退化成「只看到已跟踪文件的改动」，比整个工具失败好
      void staged.reason;
    }
  }
  const commands = buildReviewDiffCommands(safe, useBaseline ? { workTree: WORKSPACE } : {});
  if (commands === null) {
    // 理论上不可达（safe 已校验过一遍），留作最后一道保险。
    return { base: safe, files: [], risks: [], truncated: false, error: 'base 不合法' };
  }

  const data = await collectDiff(ctx.sandbox, cwd, commands, useBaseline);
  if (data.error) {
    return { base: safe, files: [], risks: [], truncated: data.truncated, error: data.error };
  }
  const analysis = analyzeUnifiedDiff(data.diff, data.nameStatus);
  return {
    base: safe,
    files: analysis.files,
    risks: analysis.risks,
    truncated: data.truncated || analysis.truncated,
  };
}

interface CollectedDiff {
  diff: string;
  nameStatus: string;
  truncated: boolean;
  error?: string;
}

async function collectDiff(
  sandbox: ToolContext['sandbox'],
  cwd: string,
  commands: { nameStatus: string; diff: string },
  useBaseline: boolean,
): Promise<CollectedDiff> {
  // 基线模式下 cwd 无所谓（`--work-tree` 是绝对路径）；普通模式下 cwd 决定仓库位置。
  const execOpts = useBaseline ? { timeoutMs: REVIEW_DIFF_TIMEOUT_MS } : { cwd, timeoutMs: REVIEW_DIFF_TIMEOUT_MS };
  // 先跑 --name-status（小、快）：不是仓库 / 没装 git 时能立刻给出原因，不必再拉 8MB diff。
  const ns = await sandbox.exec(commands.nameStatus, execOpts);
  if (ns.exitCode === -1) {
    return {
      diff: '',
      nameStatus: '',
      truncated: true,
      error: `review_diff 超时（${REVIEW_DIFF_TIMEOUT_MS / 1000}s）：${cwd}`,
    };
  }
  if (ns.exitCode !== 0) {
    return { diff: '', nameStatus: '', truncated: false, error: gitErrorText(ns.exitCode, ns.stderr, cwd) };
  }

  const df = await sandbox.exec(commands.diff, execOpts);
  if (df.exitCode === -1) {
    return { diff: '', nameStatus: ns.stdout, truncated: true, error: `git diff 超时（${REVIEW_DIFF_TIMEOUT_MS / 1000}s）：${cwd}` };
  }
  if (df.exitCode !== 0) {
    return { diff: '', nameStatus: ns.stdout, truncated: false, error: gitErrorText(df.exitCode, df.stderr, cwd) };
  }

  // 封顶：只要开头 8MB，足够做规律标记（与 FC 同口径）。
  const bytes = Buffer.byteLength(df.stdout, 'utf8');
  if (bytes > REVIEW_DIFF_MAX_BYTES) {
    const truncatedDiff = df.stdout.slice(0, REVIEW_DIFF_MAX_BYTES);
    return { diff: truncatedDiff, nameStatus: ns.stdout, truncated: true };
  }
    return { diff: df.stdout, nameStatus: ns.stdout, truncated: false };
}

/** 每条规则的严重度：给模型看的排序依据（人话在前，建议在后）。 */
const RULE_HINTS: Record<string, string> = {
  'secret-literal': '密钥泄露：交付前必须删掉，改用环境变量占位',
  'sensitive-config-changed': '敏感配置被改：确认不是把密钥写进了仓库',
  'auth-removed': '鉴权被删：确认不是把登录校验去掉了',
  'dangerous-command-rm': '危险删除命令：确认不会误删用户数据',
  'dangerous-command-curl-pipe': '下载即执行：确认来源可信',
  'dangerous-command-chmod': '权限放开：确认确有必要',
  'sql-concat': 'SQL 拼接：考虑改用参数化查询',
  'command-exec': '命令执行调用：确认参数不是用户输入',
  'dependency-changed': '依赖变更：确认是有意升级 / 新增',
  'missing-tests': '改了源码没改测试：考虑补测试',
};

export const reviewDiffTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'review_diff',
      description: `只读审查当前工作区的 git 改动（默认对比 HEAD，即未提交的改动）。不写入任何东西、不执行被审代码。
返回 { base, files: [{status, path, added, removed}], risks: [{rule, file, line, message, snippet}], truncated }。
risks 为空表示没有命中的规则（不代表代码完全没问题）。交付前自查一遍是个好习惯。`,
      parameters: {
        type: 'object',
        properties: {
          base: {
            type: 'string',
            description: '可选：对比基准，默认 HEAD。也可以是 HEAD~1 / 分支名 / commit sha。',
          },
          cwd: {
            type: 'string',
            description: `可选：仓库目录，默认 ${WORKSPACE}。`,
          },
        },
        required: [],
      },
    },
  },
  async run(input, ctx): Promise<ToolResult> {
    const result = await reviewDiff(ctx, { base: input.base, cwd: input.cwd });
    if (result.error) {
      // 工具本身失败（不是「代码有问题」）：返回失败，让模型看到原因。
      return {
        ok: false,
        summary: `review_diff 失败：${result.error.slice(0, 120)}`,
        content: JSON.stringify({ error: result.error, base: result.base, files: [], risks: [], truncated: result.truncated }),
      };
    }
    const counts = result.risks.reduce<Record<string, number>>((acc, r) => {
      acc[r.rule] = (acc[r.rule] ?? 0) + 1;
      return acc;
    }, {});
    const summary =
      result.risks.length === 0
        ? `review_diff ${result.base}：改了 ${result.files.length} 个文件，没有命中规则`
        : `review_diff ${result.base}：改了 ${result.files.length} 个文件，${result.risks.length} 条提醒（${Object.keys(counts).join(' / ')}）`;
    return {
      ok: true,
      summary,
      content: JSON.stringify({
        base: result.base,
        files: result.files,
        risks: result.risks,
        truncated: result.truncated,
        // 把「怎么办」也一并给模型：规则名对模型不直观，附一句人话建议。
        hints: Object.fromEntries(result.risks.map((r) => [r.rule, RULE_HINTS[r.rule] ?? null]).filter(([, v]) => v !== null)),
      }),
    };
  },
};
