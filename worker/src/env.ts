// 极简 .env 读取（仓库根的 .env 已在 .gitignore；线上由 k8s Secret 注入，这里只是本地开发方便）。
// 不引第三方依赖：只支持 KEY=VALUE、# 注释、可选的引号。
import { readFileSync } from 'node:fs';

export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = value;
  }
  return out;
}

/** 只填环境里还没有的键（真实 env 优先于 .env）。 */
export function loadDotEnv(path: string, env: NodeJS.ProcessEnv = process.env): void {
  const parsed = parseDotEnv(readFileSync(path, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] === undefined || env[key] === '') env[key] = value;
  }
}
