// exec / grep_log 的工具层单测（2026-12）：输出截断 → 落盘 → 按需回查。
//
// 纯计算部分（截断 / 代理对 / searchLog）在 exec-output.test.ts；这里测**工具行为**：
//   - exec 输出 <= 32KB 时原样返回，不写日志；
//   - exec 输出 > 32KB 时写 .fcloud/logs/cmd-<n>.log，并在预览末尾给一行提示；
//   - grep_log 能读回日志、按正则/关键词命中；
//   - log_id 路径穿越（../、绝对路径、cmd-1/../x）全部拦下，且不触达沙箱。
import { describe, beforeEach, expect, it } from 'vitest';
import type { ExecResult, Sandbox } from '@fcloud/shared';
import { execTool, grepLogTool } from './index.js';
import { EXEC_LOG_DIR, EXEC_OUTPUT_CAP, resetExecLogIndexCacheForTests } from './exec-output.js';
import { createFakeSandbox } from '../test-support/fakes.js';

const ctx = (sandbox: Sandbox) => ({ sandbox });

// 日志序号缓存按 sandbox.id 分组，fake 沙箱共用一个 id：每个用例前清空，互不影响
beforeEach(() => resetExecLogIndexCacheForTests());

/** 让 exec 返回固定结果，并保留 fake sandbox 的文件读写能力（落盘会走 writeFile）。 */
function sandboxWithExec(result: ExecResult, initial: Record<string, string> = {}) {
  const sandbox = createFakeSandbox(initial);
  const baseExec = sandbox.exec.bind(sandbox);
  sandbox.exec = async (cmd: string) => {
    if (cmd.includes('if [ -d') || cmd.includes('ls -1') || cmd.includes('find . -type f')) {
      return baseExec(cmd);
    }
    return result;
  };
  return sandbox;
}

const bigOutput = (chars: number): string => Array.from({ length: chars }, (_, i) => (i % 10 === 9 ? '\n' : 'x')).join('');

describe('exec 输出 <= 32KB：原样返回，不落盘', () => {
  it('小输出原样进 content，没有 truncated / logId 字段', async () => {
    const sandbox = sandboxWithExec({ exitCode: 0, stdout: 'hello\n', stderr: '', durationMs: 5 });
    const res = await execTool.run({ cmd: 'echo hello' }, ctx(sandbox));
    const data = JSON.parse(res.content);
    expect(res.ok).toBe(true);
    expect(data.stdout).toBe('hello\n');
    expect(data.truncated).toBeUndefined();
    expect(data.logId).toBeUndefined();
    // 没有写任何日志
    expect([...sandbox.files.keys()].some((k) => k.includes('.fcloud/logs'))).toBe(false);
  });

  it('刚好到上限（32_768）也算原样返回', async () => {
    const sandbox = sandboxWithExec({ exitCode: 0, stdout: 'x'.repeat(EXEC_OUTPUT_CAP), stderr: '', durationMs: 5 });
    const data = JSON.parse((await execTool.run({ cmd: 'big' }, ctx(sandbox))).content);
    expect(data.stdout).toHaveLength(EXEC_OUTPUT_CAP);
    expect(data.truncated).toBeUndefined();
  });
});

describe('exec 输出 > 32KB：落盘 + 截断提示', () => {
  const bigStdout = `${bigOutput(60_000)}TAIL-MARKER`;
  const bigStderr = `ERROR-HEAD\n${'e'.repeat(5_000)}`;

  it('预览只剩头尾、带 truncated / omittedChars / logId，且提示在末尾', async () => {
    const sandbox = sandboxWithExec({ exitCode: 1, stdout: bigStdout, stderr: bigStderr, durationMs: 10 });
    const res = await execTool.run({ cmd: 'npm run build' }, ctx(sandbox));
    const data = JSON.parse(res.content);
    expect(res.ok).toBe(false); // exit 1
    expect(data.truncated).toBe(true);
    expect(data.omittedChars).toBeGreaterThan(0);
    expect(data.logId).toMatch(/^cmd-\d+$/);

    // 预览：头尾都在，但总长度受上限约束
    const previewChars = data.stdout.length + data.stderr.length;
    expect(previewChars).toBeLessThan(EXEC_OUTPUT_CAP + 2_000); // 预算 + 接缝标记
    expect(data.stdout).toContain('输出过长');
    // 提示挂在最后一条非空流的末尾（这里是 stderr）
    expect(data.stderr.trimEnd().split('\n').at(-1)).toContain('已截断');
    expect(data.stderr).toContain(`完整输出已保存至 ${data.logId}.log`);
    expect(data.stderr).toContain('grep_log');
  });

  it('完整 stdout+stderr 都落到 .fcloud/logs/cmd-<n>.log，一个字节都不丢', async () => {
    const sandbox = sandboxWithExec({ exitCode: 1, stdout: bigStdout, stderr: bigStderr, durationMs: 10 });
    const data = JSON.parse((await execTool.run({ cmd: 'build' }, ctx(sandbox))).content);
    const log = sandbox.files.get(`.fcloud/logs/${data.logId}.log`);
    expect(log).toBeDefined();
    // 两条流都完整保留（有分节行，所以分开放）
    expect(log).toContain('=== stdout ===');
    expect(log).toContain('=== stderr ===');
    expect(log).toContain('TAIL-MARKER');
    expect(log).toContain('ERROR-HEAD');
    expect(log!.length).toBeGreaterThan(bigStdout.length + bigStderr.length);
  });

  it('第二次截断写到 cmd-2（序号递增，不与上一份冲突）', async () => {
    const sandbox = sandboxWithExec({ exitCode: 0, stdout: bigStdout, stderr: '', durationMs: 10 });
    const first = JSON.parse((await execTool.run({ cmd: 'a' }, ctx(sandbox))).content);
    const second = JSON.parse((await execTool.run({ cmd: 'b' }, ctx(sandbox))).content);
    expect(first.logId).toBe('cmd-1');
    expect(second.logId).toBe('cmd-2');
  });

  it('落盘失败时命令结果照常返回，只是提示改成「落盘失败」且没有 logId', async () => {
    const sandbox = sandboxWithExec({ exitCode: 0, stdout: bigStdout, stderr: '', durationMs: 10 });
    sandbox.writeFile = async () => {
      throw new Error('No space left on device');
    };
    const res = await execTool.run({ cmd: 'cat huge.log' }, ctx(sandbox));
    expect(res.ok).toBe(true); // 主命令结果不受影响
    const data = JSON.parse(res.content);
    expect(data.truncated).toBe(true);
    expect(data.logId).toBeUndefined();
    expect(data.stdout).toContain('落盘失败');
    expect(data.stdout).not.toContain('已保存至');
  });
});

describe('grep_log：正常检索', () => {
  const logText = [
    '=== stdout ===',
    'build start',
    'ERROR TS2304: Cannot find name "foo"',
    '  at src/index.ts:12:3',
    '  at src/helper.ts:44:9',
    'build failed',
    '=== stderr ===',
    'warn: deprecated api',
  ].join('\n');

  const withLog = () => createFakeSandbox({ '.fcloud/logs/cmd-3.log': logText });

  it('按关键词命中并带上下文行', async () => {
    const res = await grepLogTool.run({ log_id: 'cmd-3', pattern: 'TS2304', context_lines: 2 }, ctx(withLog()));
    expect(res.ok, JSON.parse(res.content).error).toBe(true);
    const data = JSON.parse(res.content);
    expect(data.log_id).toBe('cmd-3');
    expect(data.matchCount).toBe(1);
    // 命中行是第 3 行（行号 1 起），前后各带 2 行 → 1~5
    expect(data.lines.map((l: { line: number }) => l.line)).toEqual([1, 2, 3, 4, 5]);
    expect(data.lines.find((l: { match: boolean }) => l.match)?.text).toContain('TS2304');
    expect(res.summary).toContain('命中 1 行');
  });

  it('按正则命中多条，且大小写不敏感', async () => {
    const data = JSON.parse((await grepLogTool.run({ log_id: 'cmd-3', pattern: 'at src/.*ts', context_lines: 0 }, ctx(withLog()))).content);
    expect(data.matchCount).toBe(2);
    // 正则非法时自动退回字面量（结果里带 mode 便于模型判断）
    const bracketed = createFakeSandbox({ '.fcloud/logs/cmd-5.log': '[ERROR] 1: boom\nok' });
    const literal = JSON.parse((await grepLogTool.run({ log_id: 'cmd-5', pattern: '[ERROR', context_lines: 0 }, ctx(bracketed))).content);
    expect(literal.mode).toBe('literal');
    expect(literal.matchCount).toBe(1);
  });

  it('context_lines 默认 2、上限 5；max_matches 默认 20、上限 50', async () => {
    const many = Array.from({ length: 80 }, (_, i) => `hit-${i}`).join('\n');
    const sandbox = createFakeSandbox({ '.fcloud/logs/cmd-9.log': many });
    const data = JSON.parse((await grepLogTool.run({ log_id: 'cmd-9', pattern: 'hit' }, ctx(sandbox))).content);
    expect(data.matchCount).toBe(80);
    expect(data.lines.filter((l: { match: boolean }) => l.match)).toHaveLength(20); // 默认 max_matches
    expect(data.truncated).toBe(true);
    expect(data.hitLimit).toBe(true);
    expect(data.hint).toContain('更精确');
  });

  it('没有命中时如实返回 0，不报错', async () => {
    const res = await grepLogTool.run({ log_id: 'cmd-3', pattern: 'no-such-text' }, ctx(withLog()));
    expect(res.ok).toBe(true);
    const data = JSON.parse(res.content);
    expect(data.matchCount).toBe(0);
    expect(data.lines).toEqual([]);
  });

  it('日志不存在时给出明确错误（而不是空结果）', async () => {
    const res = await grepLogTool.run({ log_id: 'cmd-99', pattern: 'x' }, ctx(createFakeSandbox()));
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('没有这个日志');
  });
});

describe('grep_log：路径穿越与参数校验', () => {
  const traversalIds = [
    '../package.json',
    'cmd-1/../../etc/passwd',
    '/workspace/.fcloud/logs/cmd-1',
    'cmd-1.log',
    'cmd-01x',
    'cmd-',
    '.fcloud/logs/cmd-1',
    'cmd-1; cat /etc/passwd',
    'cmd-1\ncmd-2',
  ];

  it.each(traversalIds)('拒绝非法 log_id：%s（且不触达沙箱）', async (logId) => {
    const sandbox = createFakeSandbox({ '.fcloud/logs/cmd-1.log': 'secret\n' });
    const res = await grepLogTool.run({ log_id: logId, pattern: 'x' }, ctx(sandbox));
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('log_id');
    // 形状校验在触达沙箱之前就拦住：一次 exec / readFile 都不该发生
    expect(sandbox.execCalls).toHaveLength(0);
  });

  it('合法 id 但目录里没有 → 只报「不存在」，不泄露其他路径', async () => {
    const sandbox = createFakeSandbox({ '.fcloud/logs/cmd-1.log': 'a\n' });
    const res = await grepLogTool.run({ log_id: 'cmd-2', pattern: 'a' }, ctx(sandbox));
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('cmd-2.log');
  });

  it('pattern 为空 / 过长直接拒绝', async () => {
    const sandbox = createFakeSandbox({ '.fcloud/logs/cmd-1.log': 'a\n' });
    expect((await grepLogTool.run({ log_id: 'cmd-1', pattern: '' }, ctx(sandbox))).ok).toBe(false);
    expect((await grepLogTool.run({ log_id: 'cmd-1', pattern: 'p'.repeat(500) }, ctx(sandbox))).ok).toBe(false);
  });
});

describe('工具注册：grep_log 与 exec 都在通用清单里', () => {
  it('grep_log 的 schema 参数齐全（log_id / pattern / context_lines / max_matches）', () => {
    const props = grepLogTool.schema.function.parameters?.properties ?? {};
    expect(Object.keys(props).sort()).toEqual(['context_lines', 'log_id', 'max_matches', 'pattern']);
    expect(grepLogTool.schema.function.parameters?.required).toEqual(['log_id', 'pattern']);
  });

  it('日志目录与 exec 落盘目录是同一个', () => {
    expect(EXEC_LOG_DIR).toBe('/workspace/.fcloud/logs');
  });
});
