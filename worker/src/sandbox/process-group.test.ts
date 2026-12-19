// 进程组中止的单测（2026-12 漏洞 3 的执行侧）。
//
// 背景：kubectl exec 断开不会杀掉远端进程。令牌被回收后必须真的把重活的进程组杀掉，
// 否则内存不释放、额度被用两次。
import { describe, expect, it, vi } from 'vitest';
import {
  KILL_ESCALATE_MS,
  killHeavyProcessGroup,
  parsePgid,
  pgidPath,
  wrapWithProcessGroup,
} from './process-group.js';

/** 假沙箱：可配置 pgid 文件内容 + kill 命令的退出码。 */
function fakeSandbox(opts: {
  pgid?: string | null;
  termExit?: number;
  probeExit?: number;
  killExit?: number;
}) {
  const commands: string[] = [];
  return {
    commands,
    async readFile(path: string) {
      if (opts.pgid === null || opts.pgid === undefined) throw new Error(`ENOENT: ${path}`);
      return new TextEncoder().encode(opts.pgid);
    },
    async exec(cmd: string) {
      commands.push(cmd);
      const exit = ((): number => {
        if (cmd.startsWith('kill -TERM')) return opts.termExit ?? 0;
        if (cmd.startsWith('kill -0')) return opts.probeExit ?? 1;
        if (cmd.startsWith('kill -KILL')) return opts.killExit ?? 0;
        return 0;
      })();
      return { exitCode: exit, stdout: '', stderr: '', durationMs: 0 };
    },
  };
}

describe('pgidPath / wrapWithProcessGroup', () => {
  it('pgid 路径只保留安全字符（防路径穿越）', () => {
    expect(pgidPath('op-1')).toBe('/tmp/heavy-op-1.pgid');
    // `../` 里只有 A-Za-z0-9_- 保留，其余（含 `/` 与 `.`）全变成 `_` ——
    // 结果始终落在 /tmp 下的一层文件里，不可能穿越。
    expect(pgidPath('../../etc/passwd')).toBe('/tmp/heavy-______etc_passwd.pgid');
    expect(pgidPath('a b/c')).toBe('/tmp/heavy-a_b_c.pgid');
    // 关键：替换后不可能出现 `/` 或 `..`
    expect(pgidPath('../../x')).not.toContain('..');
  });

  it('命令被包成 setsid + 记录 pgid + wait，且单引号正确转义', () => {
    const wrapped = wrapWithProcessGroup('soffice --convert-to pdf "a.docx"', 'op-9');
    expect(wrapped).toContain('setsid sh -c ');
    expect(wrapped).toContain(`/tmp/heavy-op-9.pgid`);
    // 2026-12：pgid 要在 setsid 子进程**内部**写（`echo $$`），不能只靠外层 `$!` ——
    // setsid 二次 fork 时 `$!` 是已退出的父进程 pid，那个 pgid 杀不到任何东西。
    expect(wrapped).toContain('echo $$ >');
    // 3.26.1 回归：原命令前绝不能加 exec（cd /workspace/video && ... 会被 exec 报 exit 127）
    expect(wrapped).not.toContain('exec soffice');
    expect(wrapped).toContain('echo $$ > /tmp/heavy-op-9.pgid; soffice');
    const compound = wrapWithProcessGroup('cd /workspace/video && npx remotion render src/index.ts Main /workspace/dist/video.mp4', 'op-vid');
    expect(compound).toContain('echo $$ > /tmp/heavy-op-vid.pgid; cd /workspace/video && npx remotion render');
    expect(compound).not.toContain('exec cd');
    // 外层兜底：子 shell 没来得及写文件时才用 $! 补一次
    expect(wrapped).toContain('[ -f /tmp/heavy-op-9.pgid ] || echo $bg >');
    expect(wrapped).toContain('wait $bg');
    // 内含单引号时不能把 shell 结构打破
    const hard = wrapWithProcessGroup(`echo 'hi'`, 'op-9');
    expect(hard).toContain(`'\\''`);
    // 整个串里只该有一层 sh -c '...'（多一层会把内层引号提前闭合）
    expect(hard.match(/sh -c '/g)).toHaveLength(1);
  });
});

describe('parsePgid', () => {
  it('正整数通过；0 / 1 / 负数 / 非数字 / 超大值一律拒绝', () => {
    expect(parsePgid('1234')).toBe(1234);
    expect(parsePgid('  4321 \n')).toBe(4321);
    for (const bad of ['0', '1', '-5', 'abc', '', '12abc', '99999999999999']) {
      expect(parsePgid(bad), bad).toBeNull();
    }
  });
});

describe('killHeavyProcessGroup', () => {
  it('TERM 后进程已退出 → 不升级到 KILL', async () => {
    const sandbox = fakeSandbox({ pgid: '4242', probeExit: 1 });
    const sleep = vi.fn(async () => {});
    const out = await killHeavyProcessGroup(sandbox, 'op-1', { sleep });
    expect(out).toEqual({ signalled: true, escalated: false, pgid: 4242 });
    expect(sandbox.commands).toEqual(['kill -TERM -4242', 'kill -0 -4242', 'rm -f /tmp/heavy-op-1.pgid']);
    expect(sleep).toHaveBeenCalledWith(KILL_ESCALATE_MS);
  });

  it('TERM 后进程还在 → 升级到 KILL', async () => {
    const sandbox = fakeSandbox({ pgid: '777', probeExit: 0, killExit: 0 });
    const out = await killHeavyProcessGroup(sandbox, 'op-2', { sleep: async () => {} });
    expect(out).toEqual({ signalled: true, escalated: true, pgid: 777 });
    expect(sandbox.commands).toEqual(['kill -TERM -777', 'kill -0 -777', 'kill -KILL -777', 'rm -f /tmp/heavy-op-2.pgid']);
  });

  it('没有 pgid 文件（非重活 / 还没写到）→ 什么都不做，不发信号', async () => {
    const sandbox = fakeSandbox({ pgid: null });
    const out = await killHeavyProcessGroup(sandbox, 'op-3', { sleep: async () => {} });
    expect(out).toEqual({ signalled: false, escalated: false, pgid: null });
    expect(sandbox.commands).toEqual([]);
  });

  it('pgid 文件内容非法（0 / 1 / 垃圾）→ 拒绝执行 kill -1 这种误杀', async () => {
    for (const bad of ['1', '0', 'not-a-number']) {
      const sandbox = fakeSandbox({ pgid: bad });
      const out = await killHeavyProcessGroup(sandbox, 'op-4', { sleep: async () => {} });
      expect(out.pgid, bad).toBeNull();
      expect(sandbox.commands, bad).toEqual([]);
    }
  });

  it('exec 抛错也不外抛（中止是清理动作，不能拖垮任务）', async () => {
    const sandbox = {
      async readFile() {
        return new TextEncoder().encode('555');
      },
      async exec() {
        throw new Error('沙箱已不存在');
      },
    };
    const out = await killHeavyProcessGroup(sandbox, 'op-5', { sleep: async () => {} });
    expect(out).toEqual({ signalled: false, escalated: false, pgid: 555 });
  });
});
