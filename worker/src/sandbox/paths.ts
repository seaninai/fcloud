// 沙箱路径约束：agent 的所有文件工具只能碰 /workspace 里面。
// 移植自 FinalCheck 的路径闸（agent-tools.mjs assertPathAllowed），
// 但语义换成沙箱的 POSIX 路径，不再做 Windows 盘符 / 8.3 短名处理。
import { posix } from 'node:path';
import { SANDBOX_WORKDIR } from '@fcloud/shared';

export const WORKSPACE = SANDBOX_WORKDIR; // '/workspace'

export class PathEscapeError extends Error {
  readonly input: string;
  constructor(input: string) {
    super(`路径越界：${input} 不在 ${WORKSPACE} 内`);
    this.name = 'PathEscapeError';
    this.input = input;
  }
}

/**
 * 把工具参数里的路径规范成沙箱内的绝对路径。
 * - 相对路径按 /workspace 解析（模型常写 `dist/index.html`）
 * - `..` 折叠后必须仍在 /workspace 内，否则抛 PathEscapeError
 */
export function resolveWorkspacePath(input: unknown): string {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new PathEscapeError(String(input));
  }
  const raw = input.trim().replace(/\\/g, '/');
  // `~` 不做展开：沙箱里没有用户主目录，出现它就说明模型在写本机风格路径。
  if (raw.startsWith('~')) throw new PathEscapeError(raw);
  const abs = raw.startsWith('/') ? posix.normalize(raw) : posix.normalize(posix.join(WORKSPACE, raw));
  if (abs !== WORKSPACE && !abs.startsWith(`${WORKSPACE}/`)) {
    throw new PathEscapeError(raw);
  }
  return abs;
}

/** 给 shell 命令用：单引号包裹，内部单引号转义。 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
