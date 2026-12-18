// CLI 级别的冒烟：真的 spawn `node scripts/eval/run.mjs`，对着假服务器跑一遍。
//
// 为什么还要这一层：run.test.mjs 是 import 调用（覆盖逻辑），但命令行参数、环境变量、
// 退出码、结果文件落盘这几件事只有在子进程里才走得通。这条用例把它串起来。
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startFakeApi, TEST_COOKIE } from './fake-api.mjs';

const RUN = fileURLToPath(new URL('../run.mjs', import.meta.url));
const COMPARE = fileURLToPath(new URL('../compare.mjs', import.meta.url));

let server = null;
let dir = null;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fc-eval-cli-'));
});

afterEach(async () => {
  await server?.close();
  server = null;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
});

/** 跑一个命令，收集 stdout/stderr/退出码。 */
function runNode(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('CLI：node scripts/eval/run.mjs', () => {
  it('真子进程跑一题：结果落盘、退出码 0、会话被清理、日志不含 cookie', async () => {
    // web-landing 的 expect 要求回复里出现「手冲」「闷蒸」，所以假服务器给一句带关键词的回复
    server = await startFakeApi({ build: true, status: 'done', reply: '手冲咖啡的第一步是闷蒸。' });
    const out = join(dir, 'results', 'cli.json');
    const result = await runNode([
      RUN, '--base', server.origin, '--cases', 'web-landing', '--out', out, '--label', 'cli',
    ], { EVAL_COOKIE: TEST_COOKIE });

    expect(result.code, `stderr=${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('web-landing#1');
    // cookie 只能以脱敏形式出现
    expect(result.stdout).toContain('…');
    expect(result.stdout).not.toContain(TEST_COOKIE.slice(8));

    const written = JSON.parse(await readFile(out, 'utf8'));
    expect(written.label).toBe('cli');
    expect(written.runs).toHaveLength(1);
    expect(written.runs[0]).toMatchObject({ caseId: 'web-landing', pass: true });
    expect(server.calls.deletes).toEqual([server.calls.conversations[0].id]);
  });

  it('cookie 无效：退出码 1，stderr/stdout 都不回显 cookie', async () => {
    server = await startFakeApi({ build: true, status: 'done' });
    const out = join(dir, 'bad.json');
    const bad = `fc_sess=${'q'.repeat(43)}`;
    const result = await runNode([
      RUN, '--base', server.origin, '--cases', 'web-landing', '--out', out,
    ], { EVAL_COOKIE: bad });
    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).not.toContain('q'.repeat(43));
    const written = JSON.parse(await readFile(out, 'utf8'));
    expect(written.runs[0].status).toBe('failed');
  });

  it('compare CLI 两次固定结果 → 有回归小节与「样本少」标注', async () => {
    const before = join(dir, 'before.json');
    const after = join(dir, 'after.json');
    const run = (caseId, pass) => ({ key: `${caseId}#1`, caseId, category: 'web', repeat: 1, status: 'completed', pass });
    await writeFile(before, JSON.stringify({ label: 'before', cases: [{ id: 'a', category: 'web' }], runs: [run('a', true)] }));
    await writeFile(after, JSON.stringify({ label: 'after', cases: [{ id: 'a', category: 'web' }], runs: [run('a', false)] }));

    const result = await runNode([COMPARE, before, after]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('## 回归（改前通过、改后失败）');
    expect(result.stdout).toContain('| a | 1/1 | 0/1 |');
    expect(result.stdout).toContain('样本少，仅供参考');
  });
});
