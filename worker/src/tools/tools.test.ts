import { describe, expect, it } from 'vitest';
import type { Sandbox } from '@fcloud/shared';
import {
  editFileTool,
  findTool,
  keepEnds,
  listDirTool,
  readFileTool,
  writeFileTool,
  TOOL_SCHEMAS,
} from './index.js';
import { createFakeSandbox } from '../test-support/fakes.js';

const ctx = (sandbox: Sandbox) => ({ sandbox });

describe('工具清单', () => {
  it('issue #4 要求的 6 个工具 + issue #114 的 render_video 都在，且路径限制在 /workspace', () => {
    const names = TOOL_SCHEMAS.map((s) => s.function.name);
    expect(names).toEqual(['read_file', 'write_file', 'edit_file', 'list_dir', 'grep', 'exec', 'render_video']);
    for (const name of names) expect(findTool(name)).toBeDefined();
  });
});

describe('read_file', () => {
  it('返回原始内容切片 + 续读信息', async () => {
    const content = 'a'.repeat(30_000);
    const sandbox = createFakeSandbox({ 'big.txt': content });
    const res = await readFileTool.run({ path: 'big.txt', limit: 10_000 }, ctx(sandbox));
    expect(res.ok).toBe(true);
    const data = JSON.parse(res.content);
    expect(data.totalChars).toBe(30_000);
    expect(data.content).toHaveLength(10_000);
    expect(data.nextOffset).toBe(10_000);
    expect(data.truncated).toBe(true);
  });

  it('短文件一次读完，nextOffset 为 null', async () => {
    const sandbox = createFakeSandbox({ 'a.txt': 'hello' });
    const data = JSON.parse((await readFileTool.run({ path: 'a.txt' }, ctx(sandbox))).content);
    expect(data.content).toBe('hello');
    expect(data.nextOffset).toBeNull();
  });

  it('文件不存在时返回 error', async () => {
    const sandbox = createFakeSandbox();
    const res = await readFileTool.run({ path: 'nope.txt' }, ctx(sandbox));
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('文件不存在');
  });

  it('路径越界被拒绝，并且不触达沙箱', async () => {
    const sandbox = createFakeSandbox();
    const res = await readFileTool.run({ path: '../../etc/passwd' }, ctx(sandbox));
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('路径越界');
    expect(sandbox.execCalls).toHaveLength(0);
  });
});

describe('write_file', () => {
  it('写入成功并自动建父目录（由 sandbox.writeFile 负责）', async () => {
    const sandbox = createFakeSandbox();
    const res = await writeFileTool.run({ path: 'dist/index.html', content: '<p>x</p>' }, ctx(sandbox));
    expect(res.ok).toBe(true);
    expect(sandbox.files.get('dist/index.html')).toBe('<p>x</p>');
    expect(JSON.parse(res.content).totalLines).toBe(1);
  });

  it('content 不是字符串时拒绝', async () => {
    const sandbox = createFakeSandbox();
    const res = await writeFileTool.run({ path: 'a.txt', content: 123 }, ctx(sandbox));
    expect(res.ok).toBe(false);
    expect(sandbox.files.size).toBe(0);
  });

  it('越界路径不写入', async () => {
    const sandbox = createFakeSandbox();
    const res = await writeFileTool.run({ path: '/etc/passwd', content: 'x' }, ctx(sandbox));
    expect(res.ok).toBe(false);
    expect(sandbox.files.size).toBe(0);
  });
});

describe('edit_file', () => {
  const initial = { 'a.txt': 'line1\nline2\nline3\n' };

  it('唯一匹配时做替换，返回起始行号', async () => {
    const sandbox = createFakeSandbox(initial);
    const res = await editFileTool.run({ path: 'a.txt', old_string: 'line2', new_string: 'LINE2' }, ctx(sandbox));
    expect(res.ok).toBe(true);
    expect(JSON.parse(res.content).line).toBe(2);
    expect(sandbox.files.get('a.txt')).toBe('line1\nLINE2\nline3\n');
  });

  it('不存在时报告「未找到」', async () => {
    const sandbox = createFakeSandbox(initial);
    const res = await editFileTool.run({ path: 'a.txt', old_string: 'zzz', new_string: 'y' }, ctx(sandbox));
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('未找到 old_string');
  });

  it('出现多次时要求更长的上下文（必须唯一）', async () => {
    const sandbox = createFakeSandbox({ 'a.txt': 'x\nx\n' });
    const res = await editFileTool.run({ path: 'a.txt', old_string: 'x', new_string: 'y' }, ctx(sandbox));
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('出现 2 次');
    expect(sandbox.files.get('a.txt')).toBe('x\nx\n');
  });

  it('old_string 与 new_string 相同不执行', async () => {
    const sandbox = createFakeSandbox(initial);
    const res = await editFileTool.run({ path: 'a.txt', old_string: 'line2', new_string: 'line2' }, ctx(sandbox));
    expect(res.ok).toBe(false);
  });

  it('empty old_string 被拒绝', async () => {
    const sandbox = createFakeSandbox(initial);
    const res = await editFileTool.run({ path: 'a.txt', old_string: '', new_string: 'x' }, ctx(sandbox));
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('old_string 必填');
  });

  it('CRLF 文件用 LF 的 old_string 也能改，写回保持 CRLF', async () => {
    const sandbox = createFakeSandbox({ 'w.txt': 'a\r\nb\r\nc\r\n' });
    const res = await editFileTool.run({ path: 'w.txt', old_string: 'b\nc', new_string: 'B\nC' }, ctx(sandbox));
    expect(res.ok).toBe(true);
    expect(sandbox.files.get('w.txt')).toBe('a\r\nB\r\nC\r\n');
  });

  it('越界路径不读不写', async () => {
    const sandbox = createFakeSandbox();
    const res = await editFileTool.run({ path: '../x', old_string: 'a', new_string: 'b' }, ctx(sandbox));
    expect(res.ok).toBe(false);
    expect(sandbox.execCalls).toHaveLength(0);
  });
});

describe('list_dir', () => {
  it('目录在前、文件在后，带大小', async () => {
    const sandbox = createFakeSandbox({ 'dist/index.html': 'abc', 'a.txt': 'x' });
    sandbox.exec = async () =>
      ({ exitCode: 0, stdout: 'd\t0\tdist\nf\t1\ta.txt\nf\t3\tindex.html\n', stderr: '', durationMs: 0 });
    const res = await listDirTool.run({}, ctx(sandbox));
    const data = JSON.parse(res.content);
    expect(data.entries[0]).toBe('dist/');
    expect(data.dirs).toBe(1);
    expect(data.files).toBe(2);
  });

  it('目录不存在时报错', async () => {
    const sandbox = createFakeSandbox();
    sandbox.exec = async () => ({ exitCode: 0, stdout: '@@MISSING\n', stderr: '', durationMs: 0 });
    const res = await listDirTool.run({ path: 'nope' }, ctx(sandbox));
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('目录不存在');
  });

  it('越界拒绝', async () => {
    const sandbox = createFakeSandbox();
    const res = await listDirTool.run({ path: '/' }, ctx(sandbox));
    expect(res.ok).toBe(false);
  });
});

describe('keepEnds', () => {
  it('超长输出保留头尾并注明省略量', () => {
    const text = 'a'.repeat(100) + 'b'.repeat(100);
    const out = keepEnds(text, 100);
    expect(out.length).toBeLessThanOrEqual(140);
    expect(out).toContain('输出过长');
    expect(out.startsWith('a')).toBe(true);
    expect(out.endsWith('b')).toBe(true);
  });
});

describe('工具执行时只能用 Sandbox 接口', () => {
  it('worker 侧工具不碰本机 fs（源文件里没有 node:fs 导入）', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    expect(src).not.toContain("from 'node:fs");
    expect(src).not.toContain("from 'node:child_process");
  });
});
