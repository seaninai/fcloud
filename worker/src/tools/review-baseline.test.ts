// 基线仓库（issue #32 的落地前提）的单测。
//
// 这里验证的是「命令怎么拼」与「失败不致命」，不跑真 docker：
//   - 基线命令用 --git-dir（/tmp）+ --work-tree（/workspace），不带 cwd 依赖
//   - git init / add / commit 失败 → 返回 { ok:false, reason }，**不抛**
//   - 这几条写操作只发生在 /tmp 那个临时仓库里，路径常量可断言
import { describe, expect, it } from 'vitest';
import {
  REVIEW_BASELINE_GIT_DIR,
  baselineGitPrefix,
  hasReviewBaseline,
  prepareReviewBaseline,
  stageNewFilesForReview,
} from './review-baseline.js';

interface Step {
  cmd: string;
  cwd?: string;
}

function fakeSandbox(exitFor: (cmd: string) => number = () => 0): {
  sandbox: { exec(cmd: string, opts?: { cwd?: string }): Promise<{ exitCode: number; stdout: string; stderr: string }> };
  steps: Step[];
} {
  const steps: Step[] = [];
  return {
    steps,
    sandbox: {
      async exec(cmd: string, opts: { cwd?: string } = {}) {
        steps.push({ cmd, cwd: opts.cwd });
        const exitCode = exitFor(cmd);
        return { exitCode, stdout: exitCode === 0 ? 'ok' : '', stderr: exitCode === 0 ? '' : '模拟失败' };
      },
    },
  };
}

describe('路径常量', () => {
  it('基线仓库在 /tmp，不在 /workspace（不会被打进 src 归档）', () => {
    expect(REVIEW_BASELINE_GIT_DIR.startsWith('/tmp/')).toBe(true);
    expect(REVIEW_BASELINE_GIT_DIR.startsWith('/workspace')).toBe(false);
  });
});

describe('baselineGitPrefix', () => {
  it('同时带 --git-dir 与 --work-tree，且都是绝对路径', () => {
    const prefix = baselineGitPrefix('/workspace');
    expect(prefix).toContain(`--git-dir='${REVIEW_BASELINE_GIT_DIR}'`);
    expect(prefix).toContain("--work-tree='/workspace'");
  });

  it('带只读环境变量（不分页 / 不交互 / 不刷 index 锁）', () => {
    const prefix = baselineGitPrefix('/workspace');
    expect(prefix).toContain('GIT_PAGER=cat');
    expect(prefix).toContain('GIT_TERMINAL_PROMPT=0');
    expect(prefix).toContain('GIT_OPTIONAL_LOCKS=0');
  });

  it('带提交身份（沙箱里没有全局 git 配置）', () => {
    const prefix = baselineGitPrefix('/workspace');
    expect(prefix).toContain('user.name=fcloud');
    expect(prefix).toContain('user.email=fcloud@localhost');
  });
});

describe('prepareReviewBaseline：失败不致命', () => {
  it('全部成功 → { ok: true }，且三步都跑过', async () => {
    const { sandbox, steps } = fakeSandbox();
    const r = await prepareReviewBaseline(sandbox, { workTree: '/workspace' });
    expect(r).toEqual({ ok: true });
    expect(steps.map((s) => s.cmd.split(' ').slice(-1)[0] ?? '').length).toBeGreaterThan(0);
    // init / add / commit 各一条
    expect(steps).toHaveLength(3);
    expect(steps[0]!.cmd).toContain('init');
    expect(steps[1]!.cmd).toContain('add -A');
    expect(steps[2]!.cmd).toContain('commit');
  });

  it('commit 里带 --allow-empty（空工作区也要有基线）', async () => {
    const { sandbox, steps } = fakeSandbox();
    await prepareReviewBaseline(sandbox, { workTree: '/workspace' });
    expect(steps[2]!.cmd).toContain('--allow-empty');
    // 不跑 hooks：沙箱里没有配置，但显式加着更保险
    expect(steps[2]!.cmd).toContain('--no-verify');
  });

  it('add 排除 .fcloud（内部笔记不进 diff）', async () => {
    const { sandbox, steps } = fakeSandbox();
    await prepareReviewBaseline(sandbox, { workTree: '/workspace' });
    expect(steps[1]!.cmd).toContain(':!.fcloud');
  });

  it('git init 失败 → { ok:false, reason }，且不再往下跑', async () => {
    const { sandbox, steps } = fakeSandbox((cmd) => (cmd.includes('init') ? 128 : 0));
    const r = await prepareReviewBaseline(sandbox, { workTree: '/workspace' });
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toContain('git init 失败');
    expect(steps).toHaveLength(1); // 只跑了 init
  });

  it('git add 失败 → { ok:false }，不抛异常', async () => {
    const { sandbox } = fakeSandbox((cmd) => (cmd.includes('add -A') ? 1 : 0));
    const r = await prepareReviewBaseline(sandbox, { workTree: '/workspace' });
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toContain('git add 失败');
  });

  it('git commit 失败 → { ok:false }，不抛异常', async () => {
    const { sandbox } = fakeSandbox((cmd) => (cmd.includes('commit') ? 1 : 0));
    const r = await prepareReviewBaseline(sandbox, { workTree: '/workspace' });
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toContain('git commit 失败');
  });

  it('exec 本身抛错（沙箱已崩）→ 也吞成 { ok:false }', async () => {
    const sandbox = {
      async exec() {
        throw new Error('沙箱已销毁');
      },
    };
    const r = await prepareReviewBaseline(sandbox as never, { workTree: '/workspace' });
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toContain('沙箱已销毁');
  });
});

describe('hasReviewBaseline', () => {
  it('rev-parse 成功 → true', async () => {
    const { sandbox } = fakeSandbox();
    expect(await hasReviewBaseline(sandbox)).toBe(true);
  });

  it('rev-parse 失败（没有基线 / 没有 git）→ false，不抛', async () => {
    const { sandbox } = fakeSandbox(() => 128);
    expect(await hasReviewBaseline(sandbox)).toBe(false);
  });

  it('exec 抛错 → false，不抛', async () => {
    const sandbox = {
      async exec() {
        throw new Error('boom');
      },
    };
    expect(await hasReviewBaseline(sandbox as never)).toBe(false);
  });

  it('只读：只跑 rev-parse，不做任何写操作', async () => {
    const { sandbox, steps } = fakeSandbox();
    await hasReviewBaseline(sandbox);
    expect(steps).toHaveLength(1);
    expect(steps[0]!.cmd).toContain('rev-parse');
    expect(steps[0]!.cmd).not.toMatch(/\b(add|commit|checkout|push)\b/);
  });
});

// 回归：agent 新建的文件是 untracked，`git diff HEAD` 看不见它们
// （端到端实测：基线后写 dist/app.js，status 有 `?? dist/app.js` 但 diff 为空）。
describe('stageNewFilesForReview（让 untracked 新文件能被 diff 看到）', () => {
  it('用 git add --intent-to-add -A（不提交、不碰工作区）', async () => {
    const { sandbox, steps } = fakeSandbox();
    const r = await stageNewFilesForReview(sandbox, { workTree: '/workspace' });
    expect(r).toEqual({ ok: true });
    expect(steps).toHaveLength(1);
    expect(steps[0]!.cmd).toContain('add --intent-to-add -A');
    // 关键：不能是普通 add（那会把内容写进 index），更不能 commit
    expect(steps[0]!.cmd).not.toContain('commit');
    expect(steps[0]!.cmd).not.toContain(' checkout');
  });

  it('排除 .fcloud（内部笔记不进 diff）', async () => {
    const { sandbox, steps } = fakeSandbox();
    await stageNewFilesForReview(sandbox, { workTree: '/workspace' });
    expect(steps[0]!.cmd).toContain(':!.fcloud');
  });

  it('失败 → { ok:false, reason }，不抛（退化成看不到新增文件）', async () => {
    const { sandbox } = fakeSandbox(() => 1);
    const r = await stageNewFilesForReview(sandbox, { workTree: '/workspace' });
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toContain('git add -N 失败');
  });

  it('exec 抛错 → 吞成 { ok:false }', async () => {
    const sandbox = {
      async exec() {
        throw new Error('沙箱已销毁');
      },
    };
    const r = await stageNewFilesForReview(sandbox as never, { workTree: '/workspace' });
    expect(r.ok).toBe(false);
  });
});
