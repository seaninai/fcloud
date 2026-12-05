// exec 的 shell 包装（issue #138）：管道里前段失败不能报 exit 0。
//
// 覆盖 issue 点名的三种 + 边界：
//   1. python3 不存在 + 管道    → 必须非 0（修前是 0）
//   2. grep 无匹配             → 仍是 1（不能因为 pipefail 变成别的）
//   3. 正常管道成功            → 0
//   4. `cmd || true`           → 0（模型常用写法，不能被打成失败）
//   5. 无管道的命令仍然用 sh（不改变既有行为）
//
// 分两层：
//   - 脚本形状 / 选择逻辑：纯函数断言，最快；
//   - **真实退出码**：用真的 `sh` 跑生成的脚本（不依赖 docker，CI 与开发者本机都有 sh/bash）。
//     这一层是必须的 —— issue 的本质就是退出码语义，只看字符串说明不了问题。
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { buildExecScript, needsPipefail } from './exec-shell.js';

/** 跑一段脚本，返回退出码（超时 / 找不到 shell 都当作 -1）。 */
function run(script: string): number {
  const res = spawnSync('sh', ['-c', script], { encoding: 'utf8', timeout: 20_000 });
  return res.status ?? -1;
}

describe('needsPipefail：只在含管道时换成 bash -o pipefail', () => {
  it('含管道 → true', () => {
    expect(needsPipefail('cat a.txt | grep x')).toBe(true);
    expect(needsPipefail('python3 -c "print(1)" | tail -1')).toBe(true);
    expect(needsPipefail('a|b')).toBe(true);
  });

  it('不含管道 → false（继续用 sh，行为不变）', () => {
    expect(needsPipefail('ls -lh dist/')).toBe(false);
    expect(needsPipefail('node gen.mjs && ls dist')).toBe(false);
    expect(needsPipefail('grep -q x file.txt')).toBe(false);
  });

  it('管道符在引号里 → false（那是字符串内容，不是管道）', () => {
    expect(needsPipefail(`grep -q '|' file.txt`)).toBe(false);
    expect(needsPipefail('grep -q "a|b" file.txt')).toBe(false);
    // 转义的管道符也不算
    expect(needsPipefail('grep -q a\\|b file.txt')).toBe(false);
  });

  it('引号闭合后出现的管道仍能被识别', () => {
    expect(needsPipefail(`grep -q 'x' file.txt | wc -l`)).toBe(true);
  });
});

describe('buildExecScript：脚本形状', () => {
  const cwd = '/workspace';

  it('含管道时用 bash -o pipefail', () => {
    const script = buildExecScript('cat a | tail -1', cwd, 30);
    expect(script).toContain('timeout -k 2s 30s bash -o pipefail -c');
    expect(script.startsWith(`cd '/workspace' && `)).toBe(true);
  });

  it('不含管道时仍用 sh（不改变既有行为）', () => {
    const script = buildExecScript('node gen.mjs', cwd, 30);
    expect(script).toContain('timeout -k 2s 30s sh -c');
    expect(script).not.toContain('pipefail');
  });

  it('命令被安全引用（引号 / 分号不会逃逸）', () => {
    const script = buildExecScript(`echo "a b" && echo 'c;d'`, cwd, 5);
    // shellQuote 用单引号包裹并把内部单引号写成 '\''，所以整条命令是安全的单个参数
    expect(script).toContain(`'echo "a b" && echo '\\''c;d'\\'''`);
  });

  it('envPrefix 会拼进内层命令，并参与管道判定', () => {
    const withPipe = buildExecScript('cat x | tail -1', cwd, 10, "FOO='bar'");
    // shellQuote 会把内部单引号转义成 '\''，所以按「转义后」的形状断言
    expect(withPipe).toContain("export FOO='\\''bar'\\''; cat x | tail -1");
    expect(withPipe).toContain('bash -o pipefail');
    // envPrefix 里的管道在引号内，不应触发 pipefail
    const noPipe = buildExecScript('node gen.mjs', cwd, 10, "FOO='a|b'");
    expect(noPipe).not.toContain('pipefail');
  });
});

describe('真实退出码（issue #138 的核心）', () => {
  it('python3 不存在 + 管道：修前是 0，必须变成非 0', () => {
    // 用一个几乎肯定不存在的命令名，模拟模型写 python3 的情况
    const cmd = 'definitely-not-a-real-command-xyz --version | tail -1';
    // 先确认 bug：旧写法（sh -c，没有 pipefail）确实报 0
    expect(run(`timeout -k 2s 10s sh -c '${cmd}'`)).toBe(0);
    // 新写法（buildExecScript 自动选 bash -o pipefail）必须非 0
    expect(run(buildExecScript(cmd, '/tmp', 10))).not.toBe(0);
  });

  it('python3 + heredoc 管道（issue 原场景）：前段失败要暴露出来', () => {
    // 模型当时写的是 `python3 - <<EOF ... EOF | tail`，这里用同形状但保证命令不存在。
    // 注意：heredoc 必须原样传进去（不能 JSON.stringify，那会把换行变成字面量 \n）。
    const missing = ['definitely-not-real-py - <<EOF | tail -1', 'print("x")', 'EOF'].join('\n');
    // 旧写法（sh -c，无 pipefail）退出码是 0 —— 这就是 issue #138 的 bug
    expect(run(`timeout -k 2s 10s sh -c '${missing}'`)).toBe(0);
    // 新写法（自动 bash -o pipefail）必须暴露失败
    expect(run(buildExecScript(missing, '/tmp', 10))).not.toBe(0);

    // 真有 python3 时同样形状应正常（说明脚本没把合法 heredoc 判坏）
    const has = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0;
    if (has) {
      const ok = ['python3 - <<EOF | tail -1', 'print("x")', 'EOF'].join('\n');
      expect(run(buildExecScript(ok, '/tmp', 10))).toBe(0);
    }
  });

  it('grep 无匹配：仍然是 1，不能因为 pipefail 变成别的码', () => {
    const cmd = 'echo hello | grep -q zzz';
    expect(run(buildExecScript(cmd, '/tmp', 10))).toBe(1);
    // 和旧写法一致（sh 下本来就是 1）—— 证明没有误伤
    expect(run(`timeout -k 2s 10s sh -c '${cmd}'`)).toBe(1);
  });

  it('正常管道成功：0', () => {
    expect(run(buildExecScript('echo hi | grep hi', '/tmp', 10))).toBe(0);
  });

  it('`cmd || true`：pipefail 下仍是 0（模型常用写法不能被打成失败）', () => {
    // 不含管道 → 走 sh，本来就 0
    expect(run(buildExecScript('definitely-not-real-cmd-xyz || true', '/tmp', 10))).toBe(0);
    // 含管道 + || true：pipefail 也要让 `|| true` 生效
    expect(run(buildExecScript('definitely-not-real-cmd-xyz | tail -1 || true', '/tmp', 10))).toBe(0);
  });

  it('无管道命令走 sh，行为不变（&& 链式仍正常）', () => {
    expect(run(buildExecScript('echo a && echo b', '/tmp', 10))).toBe(0);
    expect(run(buildExecScript('echo a && false', '/tmp', 10))).toBe(1);
  });
});
