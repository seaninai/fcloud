import { describe, expect, it } from 'vitest';
import { PathEscapeError, resolveWorkspacePath, shellQuote } from './paths.js';

describe('resolveWorkspacePath', () => {
  it('接受相对路径，按 /workspace 解析', () => {
    expect(resolveWorkspacePath('dist/index.html')).toBe('/workspace/dist/index.html');
    expect(resolveWorkspacePath('./a/b.txt')).toBe('/workspace/a/b.txt');
  });

  it('接受 /workspace 内的绝对路径', () => {
    expect(resolveWorkspacePath('/workspace/src/main.ts')).toBe('/workspace/src/main.ts');
    expect(resolveWorkspacePath('/workspace')).toBe('/workspace');
  });

  it('反斜杠当分隔符（模型常写 Windows 风格）', () => {
    expect(resolveWorkspacePath('dist\\index.html')).toBe('/workspace/dist/index.html');
  });

  it('越界的路径一律拒绝', () => {
    const bad = ['/etc/passwd', '../outside.txt', '/workspace/../secret', '/workspace/../../etc/passwd', '~/x', '', '   '];
    for (const p of bad) expect(() => resolveWorkspacePath(p)).toThrow(PathEscapeError);
  });

  it('/workspacefoo 不算在 workspace 内（前缀边界）', () => {
    expect(() => resolveWorkspacePath('/workspacefoo/x')).toThrow(PathEscapeError);
  });

  it('非字符串输入被拒绝', () => {
    expect(() => resolveWorkspacePath(undefined)).toThrow(PathEscapeError);
    expect(() => resolveWorkspacePath(42)).toThrow(PathEscapeError);
  });
});

describe('shellQuote', () => {
  it('转义单引号', () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
    expect(shellQuote('/workspace/index.html')).toBe(`'/workspace/index.html'`);
  });
});
