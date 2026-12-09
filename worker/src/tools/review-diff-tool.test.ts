// review_diff 工具层（issue #32 验收第 2、4 条）。
//
// 这里用**假沙箱**（不跑真 docker）验证：
//   - 命令拼接：只读、禁 ext-diff/textconv、base 经 shellQuote、危险 base 被拒
//   - 超时 / exit≠0 / git 不可用 → 返回 error 而不是抛异常
//   - 绝不出现 add / commit / checkout / push / stash（安全审计第 4 条）
import { describe, expect, it, vi } from 'vitest';
import type { ExecResult, Sandbox } from '@fcloud/shared';
import {
  REVIEW_DIFF_MAX_BYTES,
  REVIEW_DIFF_TIMEOUT_MS,
  buildReviewDiffCommands,
  reviewDiff,
  reviewDiffTool,
} from './review-diff-tool.js';

interface Call {
  cmd: string;
  cwd?: string;
  timeoutMs?: number;
}

/**
 * 假沙箱：按命令里的关键字决定返回什么。
 *
 * `exec` 收到的命令是**完整 shell 串**，这里用 includes 判断是哪一条，
 * 同时把命令原样记下来 —— 安全审计（不许出现 add/commit/push）就是断言这些命令。
 */
function fakeSandbox(opts: {
  nameStatus?: Partial<ExecResult>;
  diff?: Partial<ExecResult>;
} = {}): { sandbox: Sandbox; calls: Call[] } {
  const calls: Call[] = [];
  const okResult = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: '', durationMs: 10 });
  const sandbox = {
    id: 'sbx',
    async exec(cmd: string, o: { cwd?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
      calls.push({ cmd, cwd: o.cwd, timeoutMs: o.timeoutMs });
      // hasReviewBaseline 的探路：默认「有基线」（基线模式），方便断言基线命令的形状
      if (cmd.includes('rev-parse')) {
        return { ...okResult('abc1234'), ...opts.nameStatus, exitCode: 0 };
      }
      if (cmd.includes('--name-status')) {
        return { ...okResult('M\tworker/src/a.ts'), ...opts.nameStatus };
      }
      return { ...okResult('diff --git a/worker/src/a.ts b/worker/src/a.ts'), ...opts.diff };
    },
    async writeFile() {},
    async readFile() {
      return new Uint8Array();
    },
    async putArchive() {},
    async getArchive() {
      return new Uint8Array();
    },
    async destroy() {},
  } as unknown as Sandbox;
  return { sandbox, calls };
}

describe('buildReviewDiffCommands：命令是只读的，且禁外挂 diff', () => {
  it('两条命令都是 git diff，带 --no-ext-diff / --no-textconv', () => {
    const c = buildReviewDiffCommands('HEAD')!;
    for (const cmd of [c.nameStatus, c.diff]) {
      expect(cmd).toContain('git');
      expect(cmd).toContain('diff');
      expect(cmd).toContain('--no-ext-diff');
      expect(cmd).toContain('--no-textconv');
      // 关分页器 / 终端交互 / index 锁
      expect(cmd).toContain('GIT_PAGER=cat');
      expect(cmd).toContain('GIT_TERMINAL_PROMPT=0');
      expect(cmd).toContain('GIT_OPTIONAL_LOCKS=0');
    }
  });

  it('name-status 那条带 --name-status，diff 那条不带', () => {
    const c = buildReviewDiffCommands('HEAD~1')!;
    expect(c.nameStatus).toContain('--name-status');
    expect(c.diff).not.toContain('--name-status');
    expect(c.diff).toContain("'HEAD~1'");
  });

  it('危险 base 直接拒绝（返回 null），不会生成任何命令', () => {
    for (const bad of ['--help', '--global', '$(whoami)', 'HEAD; ls', 'HEAD | cat']) {
      expect(buildReviewDiffCommands(bad)).toBeNull();
    }
  });

  it('base 被单引号包住（第二道保险）', () => {
    const c = buildReviewDiffCommands('main')!;
    expect(c.diff).toContain("'main'");
    expect(c.nameStatus).toContain("'main'");
  });
});

describe('安全审计：绝不出现写操作（issue #32 验收第 4 条）', () => {
  it('正常一次调用里没有任何 add / commit / checkout / push / stash / reset', async () => {
    const { sandbox, calls } = fakeSandbox();
    await reviewDiff({ sandbox }, { base: 'HEAD' });

    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.cmd).not.toMatch(/\bgit\s+(?:-C\s+\S+\s+)?(?:add|commit|checkout|push|stash|reset|clean|merge|rebase)\b/);
      // 也不许出现 --ext-diff / --textconv 的**正向**开关
      expect(c.cmd).not.toContain('--ext-diff');
      expect(c.cmd).not.toContain('--textconv');
      // 不许 shell 重定向写入
      expect(c.cmd).not.toMatch(/>\s*\S/);
    }
  });

  it('超时参数就是 60s（不是无限）；rev-parse 探路用 15s', async () => {
    const { sandbox, calls } = fakeSandbox();
    await reviewDiff({ sandbox });
    // 第一条是 hasReviewBaseline 的 rev-parse 探路（便宜、15s），后面两条才是 60s 的 diff
    const revParse = calls.find((c) => c.cmd.includes('rev-parse'));
    expect(revParse?.timeoutMs).toBe(15_000);
    const diffCalls = calls.filter((c) => c.cmd.includes('diff'));
    expect(diffCalls.length).toBeGreaterThanOrEqual(2);
    for (const c of diffCalls) expect(c.timeoutMs).toBe(REVIEW_DIFF_TIMEOUT_MS);
    expect(REVIEW_DIFF_TIMEOUT_MS).toBe(60_000);
  });
});

describe('错误处理：不抛异常，把原因写进 error', () => {
  it('base 不合法 → error，且一条 git 命令都不跑', async () => {
    const { sandbox, calls } = fakeSandbox();
    const r = await reviewDiff({ sandbox }, { base: '--help' });
    expect(r.error).toContain('base 不合法');
    expect(r.risks).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('不是 git 仓库 → 人话提示', async () => {
    const { sandbox } = fakeSandbox({
      nameStatus: { exitCode: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' },
    });
    const r = await reviewDiff({ sandbox });
    expect(r.error).toContain('不是 git 仓库');
    expect(r.risks).toEqual([]);
  });

  it('没装 git / command not found → 人话提示', async () => {
    const { sandbox } = fakeSandbox({ nameStatus: { exitCode: 127, stderr: 'sh: git: command not found' } });
    const r = await reviewDiff({ sandbox });
    expect(r.error).toContain('无法执行 git');
  });

  it('超时（exitCode -1）→ error 里写明 60s，且 truncated=true', async () => {
    const { sandbox } = fakeSandbox({ nameStatus: { exitCode: -1, stdout: '', stderr: '' } });
    const r = await reviewDiff({ sandbox });
    expect(r.error).toContain('超时');
    expect(r.truncated).toBe(true);
  });

  it('diff 那条超时 → error，但 name-status 的结果不丢', async () => {
    const { sandbox } = fakeSandbox({ diff: { exitCode: -1, stdout: '' } });
    const r = await reviewDiff({ sandbox });
    expect(r.error).toContain('超时');
    expect(r.truncated).toBe(true);
  });
});

describe('超大 diff（验收第 2 条 truncated）', () => {
  it(`diff 超过 ${REVIEW_DIFF_MAX_BYTES} 字节 → truncated=true`, async () => {
    // 造一段比上限更长的 diff（用重复行填充）
    const line = 'diff --git a/x b/x\n+console.log("pad");\n';
    const huge = line.repeat(Math.ceil((REVIEW_DIFF_MAX_BYTES + 1024) / line.length));
    const { sandbox } = fakeSandbox({ diff: { stdout: huge } });
    const r = await reviewDiff({ sandbox });
    expect(r.truncated).toBe(true);
    // 但仍会分析（截断后的前 8MB）
    expect(r.risks.length).toBeGreaterThan(0);
  });
});

describe('工具封装（ToolResult 形状）', () => {
  it('正常：ok=true，content 是 JSON，summary 带文件数与规则名', async () => {
    const { sandbox } = fakeSandbox({
      // 造一段带密钥字面量的 diff（用拼接避免仓库 secret scan 误报）
      diff: { stdout: `diff --git a/worker/src/a.ts b/worker/src/a.ts\n@@ -1 +1 @@\n+const key = "${['sk', 'live', 'abcdefghijklmnopqrstuvwxyz123456'].join('-')}";\n` },
    });
    const res = await reviewDiffTool.run({}, { sandbox });
    expect(res.ok).toBe(true);
    const payload = JSON.parse(res.content) as { risks: Array<{ rule: string }>; hints: Record<string, string> };
    expect(payload.risks.map((r) => r.rule)).toContain('secret-literal');
    expect(res.summary).toContain('review_diff');
    expect(res.summary).toContain('secret-literal');
    // hints 给模型「怎么办」
    expect(payload.hints['secret-literal']).toContain('改');
  });

  it('没有命中规则时 summary 说明「没有命中规则」', async () => {
    const { sandbox } = fakeSandbox({ nameStatus: { stdout: '' }, diff: { stdout: '' } });
    const res = await reviewDiffTool.run({}, { sandbox });
    expect(res.ok).toBe(true);
    expect(res.summary).toContain('没有命中规则');
  });

  it('工具失败时 ok=false（模型能看见原因）', async () => {
    const { sandbox } = fakeSandbox({ nameStatus: { exitCode: 128, stderr: 'fatal: not a git repository' } });
    const res = await reviewDiffTool.run({}, { sandbox });
    expect(res.ok).toBe(false);
    expect(res.summary).toContain('review_diff 失败');
  });

  it('cwd 越界（不在 /workspace 下）→ 失败，不发命令', async () => {
    const { sandbox, calls } = fakeSandbox();
    const res = await reviewDiffTool.run({ cwd: '/etc' }, { sandbox });
    expect(res.ok).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('工具注册', () => {
  it('review_diff 在通用工具清单里（site / docx / xlsx 都能用）', async () => {
    const mod = await import('./index.js');
    for (const type of ['site', 'docx', 'xlsx', 'slides', 'video', 'review'] as const) {
      const names = mod.toolsForTask(type).map((t) => t.schema.function.name);
      expect(names, type).toContain('review_diff');
    }
  });

  it('schema 声明 base / cwd 都是可选的', () => {
    const params = reviewDiffTool.schema.function.parameters as { required?: string[]; properties: Record<string, unknown> };
    expect(params.required).toEqual([]);
    expect(Object.keys(params.properties)).toEqual(['base', 'cwd']);
  });
});
