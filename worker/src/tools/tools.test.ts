import { describe, expect, it } from 'vitest';
import type { Sandbox } from '@fcloud/shared';
import {
  classifyHeavyExec,
  editFileTool,
  execTool,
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
  it('issue #4 要求的 6 个工具 + 联网 + issue #114 的 render_video + issue #32 的 review_diff 都在，且路径限制在 /workspace', () => {
    const names = TOOL_SCHEMAS.map((s) => s.function.name);
    expect(names).toEqual([
      'read_file',
      'write_file',
      'edit_file',
      'list_dir',
      'grep',
      // 2026-12：exec 超长输出的完整日志回查
      'grep_log',
      'exec',
      // 2026-12：高审美设计 token（按需注入，见 design-presets.ts）
      'apply_design',
      'web_fetch',
      'web_search',
      'render_video',
      // 视频截帧减肥：打包一次 + 浏览器开一次的预览截帧
      'preview_frames',
      // issue #32：只读改动审查（git diff + 确定性文本规则）
      'review_diff',
      // 3.10.0：看图
      'view_image',
    ]);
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

describe('classifyHeavyExec：执行前认出重命令（削峰 3.2）', () => {
  it.each([
    'npm install',
    'cd /workspace && npm ci --no-audit',
    'pnpm add three',
    'yarn',
    'pip install pandas',
    'npm run build',
    'npx vite build',
    'npx tsc -p .',
    'soffice --headless --convert-to pdf out.docx',
    '/usr/bin/libreoffice --convert-to pdf a.pptx',
    'ffmpeg -i a.mp4 -vf scale=640:-1 b.mp4',
    'chromium --headless --screenshot=a.png http://localhost',
    'npx playwright screenshot http://x a.png',
  ])('重：%s', (cmd) => {
    expect(classifyHeavyExec(cmd)).toBe('exec_build');
  });

  it.each([
    'ls -la',
    'cat package.json',
    'npm --version',
    'node build.mjs',
    'grep -r install docs',
    'echo "npm" > a.txt',
    'mkdir -p dist && cp -r src dist',
    'node /opt/xlsx/build.mjs sheet.json',
    '',
  ])('轻：%s', (cmd) => {
    expect(classifyHeavyExec(cmd)).toBeNull();
  });
});

describe('exec 过重活令牌（削峰 3.2）', () => {
  it('认出来的重命令：经 withOp 执行，按 exec_build 拿令牌，落一行 exec_heavy', async () => {
    const sandbox = createFakeSandbox();
    const seen: Array<{ kind: string; gateKind?: string; detail?: string | null }> = [];
    const res = await execTool.run({ cmd: 'npm install' }, {
      sandbox,
      recordOp: async () => { throw new Error('不该再事后补记'); },
      withOp: async (input, fn) => {
        seen.push({ kind: input.kind, gateKind: input.gateKind, detail: input.detail ?? null });
        return fn();
      },
    });
    expect(res.ok).toBe(true);
    expect(sandbox.execCalls).toEqual(['npm install']);
    expect(seen).toEqual([{ kind: 'exec_heavy', gateKind: 'exec_build', detail: 'npm install' }]);
  });

  it('轻命令不过闸', async () => {
    const sandbox = createFakeSandbox();
    let called = false;
    await execTool.run({ cmd: 'ls' }, {
      sandbox,
      withOp: async (_input, fn) => { called = true; return fn(); },
    });
    expect(called).toBe(false);
    expect(sandbox.execCalls).toEqual(['ls']);
  });
});

describe('exec 的 xlsx 自检拦截（2026-12 降 token）', () => {
  it('xlsx 任务拦截 soffice / libreoffice，命令不执行（含大写和 ENV 前缀）', async () => {
    for (const cmd of [
      'soffice --headless --convert-to pdf "dist/a.xlsx"',
      'cd /workspace && HOME=/tmp libreoffice --headless dist/a.xlsx',
      'LibreOffice --headless --convert-to pdf dist/a.xlsx',
    ]) {
      const sandbox = createFakeSandbox();
      const res = await execTool.run({ cmd }, { sandbox, taskType: 'xlsx' });
      expect(res.ok).toBe(false);
      expect(JSON.parse(res.content).error).toContain('系统验收');
      expect(sandbox.execCalls).toHaveLength(0);
    }
  });

  it('文件名 / 搜索词里出现 libreoffice 不误伤', async () => {
    const sandbox = createFakeSandbox();
    const res = await execTool.run({ cmd: 'ls dist/libreoffice-report.xlsx' }, { sandbox, taskType: 'xlsx' });
    expect(res.ok).toBe(true);
    expect(sandbox.execCalls).toHaveLength(1);
  });

  it('拦截 /opt/xlsx 内部探查，但放行 node /opt/xlsx/build.mjs', async () => {
    for (const cmd of [
      'grep -rn addChart /opt/xlsx/node_modules/exceljs/lib',
      'ls /opt/xlsx/node_modules | head',
      'cat /opt/xlsx/build.mjs | head -20',
    ]) {
      const sandbox = createFakeSandbox();
      const res = await execTool.run({ cmd }, { sandbox, taskType: 'xlsx' });
      expect(res.ok).toBe(false);
      expect(JSON.parse(res.content).error).toContain('不要探查');
      expect(sandbox.execCalls).toHaveLength(0);
    }
    const sandbox = createFakeSandbox();
    const allowed = await execTool.run(
      { cmd: 'node /opt/xlsx/build.mjs /workspace/sheet.json "/workspace/dist/a.xlsx"' },
      { sandbox, taskType: 'xlsx' },
    );
    expect(allowed.ok).toBe(true);
    expect(sandbox.execCalls).toHaveLength(1);
  });

  it('docx 等其它类型不拦：提示词允许它们用 LibreOffice 自检', async () => {
    const sandbox = createFakeSandbox();
    const res = await execTool.run(
      { cmd: 'soffice --headless --convert-to pdf "dist/a.docx"' },
      { sandbox, taskType: 'docx' },
    );
    expect(res.ok).toBe(true);
    expect(sandbox.execCalls).toHaveLength(1);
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
